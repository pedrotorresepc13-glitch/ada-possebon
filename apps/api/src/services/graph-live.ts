import path from 'node:path';
import type { AuthContext } from '@ada/contracts';
import { redactSecrets, wrapUntrusted } from '@ada/domain';
import { z } from 'zod';
import type { Deps } from '../core.ts';
import { audit } from '../audit.ts';
import { invalid, notFound } from '../errors.ts';
import { documentExtractors, extractDocumentText } from './document-extraction.ts';

// Same Graph application-only mailbox pattern as PCONNECT and the Outlook
// atomic actions in Activepieces. Keep credentials and authorization local.
const origin = 'https://graph.microsoft.com';
const connection = z.object({tenant:z.uuid(), clientId:z.uuid(), mailbox:z.email(), clientSecret:z.string().min(1)});
type Connection = z.infer<typeof connection>;
const id = z.string().regex(/^[A-Za-z0-9_+=/-]{1,1024}$/);
const accountId = z.uuid();
const folders = z.enum(['inbox','sentitems','drafts','archive','deleteditems','junkemail']);
const previewSelect = 'id,subject,bodyPreview,from,toRecipients,receivedDateTime,sentDateTime,hasAttachments,isRead';
const address = z.object({emailAddress:z.object({name:z.string().nullish(),address:z.string().nullish()}).nullish()});
const message = z.object({
  id, subject:z.string().nullish(), bodyPreview:z.string().nullish(),
  from:address.nullish(), toRecipients:z.array(address).optional(), replyTo:z.array(address).optional(),
  receivedDateTime:z.string().nullish(), sentDateTime:z.string().nullish(),
  hasAttachments:z.boolean().optional(), isRead:z.boolean().optional(),
  body:z.object({contentType:z.string().nullish(),content:z.string().nullish()}).nullish()
});
const attachment = z.object({id,name:z.string().nullish(),contentType:z.string().nullish(),
  size:z.number().int().nonnegative().optional(),isInline:z.boolean().optional(),'@odata.type':z.string().optional()});
const page = <T extends z.ZodType>(schema:T) => z.object({value:z.array(schema), '@odata.nextLink':z.string().max(16000).optional()});
const maxAttachmentBytes = 10 * 1024 * 1024;
const textExtensions = new Set(['.txt','.csv','.tsv','.log','.md','.json','.xml']);
const segment = (value:string) => encodeURIComponent(id.parse(value));
const clean = (label:string,value:string|null|undefined) => wrapUntrusted(label,redactSecrets(value??''));
const recipients = (items:z.infer<typeof address>[]|undefined) => (items??[]).map(a=>a.emailAddress?.address??'').filter(Boolean);
export const MailListInput = z.object({
  accountId, folder:folders.optional(), query:z.string().trim().min(1).max(300).optional(),
  limit:z.number().int().min(1).max(50).optional(), continuation:z.string().max(30000).optional()
}).strict();
export const MailReadInput = z.object({accountId,messageId:id,offset:z.number().int().nonnegative().max(2000000).optional()}).strict();
export const MailAttachmentsInput = z.object({accountId,messageId:id}).strict();
export const MailAttachmentInput = MailAttachmentsInput.extend({attachmentId:id,offset:z.number().int().nonnegative().max(8000000).optional()}).strict();

export class GraphMailboxClient {
  private readonly cfg:Connection;
  private accessToken?:string;
  constructor(raw:Connection,private readonly fetcher:typeof fetch=fetch){this.cfg=connection.parse(raw);}
  private get prefix(){return '/v1.0/users/'+encodeURIComponent(this.cfg.mailbox);}
  private async token(){
    if(this.accessToken)return this.accessToken;
    const res=await this.fetcher('https://login.microsoftonline.com/'+this.cfg.tenant+'/oauth2/v2.0/token',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
      body:new URLSearchParams({client_id:this.cfg.clientId,client_secret:this.cfg.clientSecret,grant_type:'client_credentials',scope:'https://graph.microsoft.com/.default'})
    });
    if(!res.ok)throw invalid('Microsoft Entra recusou autenticação (HTTP '+res.status+').');
    this.accessToken=z.object({access_token:z.string().min(1)}).parse(await res.json()).access_token;
    return this.accessToken;
  }
  private async response(url:URL,extra:Record<string,string>={}){
    const res=await this.fetcher(url,{
      method:'GET',redirect:'error',signal:AbortSignal.timeout(25000),
      headers:{Authorization:'Bearer '+await this.token(),Prefer:'outlook.body-content-type="text", IdType="ImmutableId"',...extra}
    });
    if(!res.ok)throw invalid('Microsoft Graph recusou a consulta (HTTP '+res.status+').');
    return res;
  }
  private url(suffix:string){
    return new URL(origin+this.prefix+suffix);
  }
  // A continuation from Graph must remain in the configured mailbox and the
  // same list endpoint. Accept both slash and OData key notation for folders.
  private listCursor(raw:string,folder?:z.infer<typeof folders>){
    const url=new URL(raw);
    const p=decodeURIComponent(url.pathname).toLowerCase();
    const mailbox=this.cfg.mailbox.toLowerCase();
    const bases=['/v1.0/users/'+mailbox,"/v1.0/users('"+mailbox+"')"];
    const suffixes=folder?['/mailfolders/'+folder+'/messages',"/mailfolders('"+folder+"')/messages"]:['/messages'];
    if(url.origin!==origin||url.username||url.password||url.hash||!bases.some(b=>suffixes.some(s=>p===b+s)))
      throw invalid('Continuação de e-mail inválida para esta caixa.');
    return url;
  }
  async list(options:{folder?:z.infer<typeof folders>;query?:string;limit?:number;next?:string}){
    const url=options.next?this.listCursor(options.next,options.folder):this.url(options.folder?'/mailFolders/'+options.folder+'/messages':'/messages');
    if(!options.next){
      url.searchParams.set('$select',previewSelect);
      url.searchParams.set('$top',String(options.limit??20));
      if(options.query)url.searchParams.set('$search','"'+options.query+'"');
      else url.searchParams.set('$orderby','receivedDateTime desc');
    }
    const res=await this.response(url,options.query?{ConsistencyLevel:'eventual'}:{});
    const data=page(message).parse(await res.json());
    return {messages:data.value,next:data['@odata.nextLink']?this.listCursor(data['@odata.nextLink'],options.folder).href:undefined};
  }
  async incomingWindow(start:string,end:string,next?:string){
    const url=next?this.listCursor(next,'inbox'):this.url('/mailFolders/inbox/messages');
    if(!next){
      url.searchParams.set('$select',previewSelect);
      url.searchParams.set('$top','20');
      url.searchParams.set('$filter','receivedDateTime ge '+new Date(start).toISOString()+' and receivedDateTime lt '+new Date(end).toISOString());
      url.searchParams.set('$orderby','receivedDateTime asc');
    }
    const data=page(message).parse(await (await this.response(url)).json());
    return {messages:data.value,next:data['@odata.nextLink']?this.listCursor(data['@odata.nextLink'],'inbox').href:undefined};
  }
  // Writes are called only after a persisted user approval; never auto-retry a POST.
  async submitApproved(input:{kind:'new'|'reply'|'forward';messageId?:string;to:string[];cc:string[];bcc:string[];subject:string;body:string;files:{name:string;contentType:string;bytes:Buffer}[]}){
    const addresses=(values:string[])=>values.map(address=>({emailAddress:{address}}));
    const url=this.url(input.kind==='new'?'/sendMail':'/messages/'+segment(input.messageId??'')+(input.kind==='reply'?'/reply':'/forward'));
    const payload=input.kind==='new'?{message:{subject:input.subject,body:{contentType:'Text',content:input.body},
      toRecipients:addresses(input.to),ccRecipients:addresses(input.cc),bccRecipients:addresses(input.bcc),
      attachments:input.files.map(f=>({'@odata.type':'#microsoft.graph.fileAttachment',name:f.name,contentType:f.contentType,contentBytes:f.bytes.toString('base64')}))},saveToSentItems:true}
      :input.kind==='reply'?{comment:input.body}:{comment:input.body,toRecipients:addresses(input.to)};
    const token=await this.token();
    try{
      const res=await this.fetcher(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(payload)});
      await res.body?.cancel();
      return {httpStatus:res.status,accepted:res.status===202,uncertain:res.status>=500||res.status===408};
    }catch{return {httpStatus:null,accepted:false,uncertain:true};}
  }
  async getMessage(messageId:string){
    const url=this.url('/messages/'+segment(messageId));
    url.searchParams.set('$select',previewSelect+',body,replyTo');
    return message.parse(await (await this.response(url)).json());
  }
  async attachments(messageId:string){
    const url=this.url('/messages/'+segment(messageId)+'/attachments');
    url.searchParams.set('$select','id,name,contentType,size,isInline');
    url.searchParams.set('$top','100');
    const data=page(attachment).parse(await (await this.response(url)).json());
    return {attachments:data.value,hasMore:Boolean(data['@odata.nextLink'])};
  }
  async file(messageId:string,attachmentId:string){
    const suffix='/messages/'+segment(messageId)+'/attachments/'+segment(attachmentId);
    const url=this.url(suffix);
    url.searchParams.set('$select','id,name,contentType,size,isInline');
    const info=attachment.parse(await (await this.response(url)).json());
    if(info['@odata.type']!=='#microsoft.graph.fileAttachment')throw invalid('Este anexo é uma referência ou item anexado, não um arquivo diretamente disponível.');
    if(info.size!==undefined&&info.size>maxAttachmentBytes)throw invalid('Anexo acima do limite de 10 MiB por leitura.');
    const res=await this.response(this.url(suffix+'/$value'));
    const length=Number(res.headers.get('content-length')??0);
    if(length>maxAttachmentBytes){await res.body?.cancel();throw invalid('Anexo acima do limite de 10 MiB por leitura.');}
    const reader=res.body?.getReader();
    if(!reader)throw invalid('Microsoft Graph não retornou o arquivo.');
    const chunks:Buffer[]=[];let total=0;
    try{
      for(;;){const r=await reader.read();if(r.done)break;total+=r.value.byteLength;if(total>maxAttachmentBytes){await reader.cancel();throw invalid('Anexo acima do limite de 10 MiB por leitura.');}chunks.push(Buffer.from(r.value));}
    }finally{reader.releaseLock();}
    return {info,bytes:Buffer.concat(chunks,total)};
  }
}
type Message=z.infer<typeof message>;
function summary(m:Message){
  return {id:m.id,subject:clean('assunto',m.subject),preview:clean('prévia de e-mail',m.bodyPreview),
    from:clean('remetente',m.from?.emailAddress?.address),to:recipients(m.toRecipients).map(a=>clean('destinatário',a)),
    receivedAt:m.receivedDateTime,sentAt:m.sentDateTime,hasAttachments:!!m.hasAttachments,isRead:m.isRead};
}
function sliceText(value:string,offset=0){
  const end=Math.min(value.length,offset+12000);
  return {content:clean('conteúdo externo',value.slice(offset,end)),totalCharacters:value.length,nextOffset:end<value.length?end:null};
}
export interface Account{ id:string;label:string;kind:string;unit_id:number;allowed_user_ids:number[];allowed_group_ids:number[];config:Record<string,unknown>;secret_enc:string|null;last_sync_at:Date|null;sending_enabled:boolean; }
export class GraphLiveService{
  constructor(private readonly d:Deps){}
  private async account(ctx:AuthContext,id:string){
    const r=await this.d.db.query<Account>('SELECT * FROM ada.integration_account WHERE id=$1 AND deleted_at IS NULL',[accountId.parse(id)]);
    const a=r.rows[0];
    if(!a||a.kind!=='email_graph'||a.config.graph_auth!=='app_only'||a.config.graph_sync!==true||!a.secret_enc||!this.d.email.canUserRead(ctx,a))throw notFound('Conta');
    return a;
  }
  private client(a:Account){return new GraphMailboxClient({tenant:String(a.config.tenant??''),clientId:String(a.config.graph_client_id??''),mailbox:String(a.config.username??''),clientSecret:this.d.cipher.decrypt(a.secret_enc!)});}
  async open(ctx:AuthContext,id:string){const account=await this.account(ctx,id);return {account,client:this.client(account)};}
  async accounts(ctx:AuthContext){
    if(!ctx.allowedUnitIds.includes(ctx.activeUnitId))return [];
    const r=await this.d.db.query<Pick<Account,'id'|'label'|'kind'|'last_sync_at'|'sending_enabled'|'unit_id'|'allowed_user_ids'|'allowed_group_ids'|'config'>>(
      "SELECT id,label,kind,last_sync_at,sending_enabled,unit_id,allowed_user_ids,allowed_group_ids,config FROM ada.integration_account WHERE deleted_at IS NULL AND kind='email_graph' AND config->>'graph_auth'='app_only' AND config->>'graph_sync'='true' AND unit_id=$1 AND secret_enc IS NOT NULL AND ($2=ANY(allowed_user_ids) OR allowed_group_ids && $3::int[] OR ($4::boolean AND config->'graph_read_unit_users'='true'::jsonb)) ORDER BY label,id LIMIT 100",
      [ctx.activeUnitId,ctx.systemUserId,ctx.groups.map(g=>g.id),this.d.email.unitReadEligible(ctx)]);
    return r.rows.map(a=>({id:a.id,label:clean('conta',a.label),lastSyncAt:a.last_sync_at,sendingEnabled:this.d.email.canUserSend(ctx,a)}));
  }
  async list(ctx:AuthContext,raw:unknown){
    const a=MailListInput.parse(raw);
    const account=await this.account(ctx,a.accountId);
    let folder=a.folder,query=a.query,next:string|undefined;
    if(a.continuation){
      const c=z.object({accountId:z.uuid(),owner:z.number(),unit:z.number(),expires:z.number(),folder:folders.optional(),query:z.string().optional(),url:z.string()})
        .parse(JSON.parse(this.d.cipher.decrypt(a.continuation)));
      if(c.accountId!==account.id||c.owner!==ctx.systemUserId||c.unit!==ctx.activeUnitId||c.expires<Date.now()||(a.folder!==undefined&&a.folder!==c.folder)||(a.query!==undefined&&a.query!==c.query))throw invalid('Continuação expirada ou de outra consulta.');
      folder=c.folder;query=c.query;next=c.url;
    }
    const result=await this.client(account).list({folder,query,limit:a.limit,next});
    await this.record(ctx,account,'email.graph_consulta_direta',{count:result.messages.length});
    return {account:account.id,scope:folder??'caixa inteira',messages:result.messages.map(summary),hasMore:Boolean(result.next),
      continuation:result.next?this.d.cipher.encrypt(JSON.stringify({accountId:account.id,owner:ctx.systemUserId,unit:ctx.activeUnitId,expires:Date.now()+30*60_000,folder,query,url:result.next})):null,
      note:'Consulta direta ao Microsoft 365, não limitada às 200 prévias locais. A pesquisa textual tem limites do provedor; refine a busca se necessário.'};
  }
  async read(ctx:AuthContext,raw:unknown){
    const a=MailReadInput.parse(raw),account=await this.account(ctx,a.accountId);
    const m=await this.client(account).getMessage(a.messageId);
    await this.record(ctx,account,'email.graph_mensagem_lida');
    return {...summary(m),replyTo:recipients(m.replyTo).map(x=>clean('responder para',x)),bodyType:m.body?.contentType,body:sliceText(m.body?.content??'',a.offset)};
  }
  async attachments(ctx:AuthContext,raw:unknown){
    const a=MailAttachmentsInput.parse(raw),account=await this.account(ctx,a.accountId);
    const result=await this.client(account).attachments(a.messageId);
    await this.record(ctx,account,'email.graph_anexos_listados',{count:result.attachments.length});
    return {...result,attachments:result.attachments.map(x=>({...x,name:clean('nome do anexo',x.name)}))};
  }
  async download(ctx:AuthContext,raw:unknown){
    const a=MailAttachmentInput.parse(raw),account=await this.account(ctx,a.accountId);
    const result=await this.client(account).file(a.messageId,a.attachmentId);
    await this.record(ctx,account,'email.graph_anexo_baixado',{bytes:result.bytes.length});
    const rawName=path.basename((result.info.name??'anexo').replaceAll('\\','/'));
    const name=Array.from(rawName,c=>c.charCodeAt(0)<32||c.charCodeAt(0)===127?'_':c).join('').slice(0,200)||'anexo';
    return {name,bytes:result.bytes};
  }
  async attachmentText(ctx:AuthContext,raw:unknown){
    const a=MailAttachmentInput.parse(raw),account=await this.account(ctx,a.accountId);
    const result=await this.client(account).file(a.messageId,a.attachmentId);
    const ext=path.extname(result.info.name??'').toLowerCase();
    let text:string;
    if(textExtensions.has(ext))text=result.bytes.toString('utf8');
    else if(Object.hasOwn(documentExtractors,ext))text=await extractDocumentText(ext,result.bytes);
    else throw invalid('Formato de anexo sem extrator: '+(ext||'desconhecido')+'.');
    await this.record(ctx,account,'email.graph_anexo_analisado',{bytes:result.bytes.length});
    return {name:clean('nome do anexo',result.info.name),size:result.bytes.length,body:sliceText(text,a.offset)};
  }
  async test(ctx:AuthContext,id:string){
    const account=await this.account(ctx,id);
    await this.client(account).list({folder:'inbox',limit:1});
    return true;
  }
  private async record(ctx:AuthContext,account:Account,action:string,details?:Record<string,unknown>){
    await audit(this.d.db,{actor:ctx.systemUserId,unit:ctx.activeUnitId,action,targetType:'integration_account',targetId:account.id,outcome:'ok',details});
  }
}
