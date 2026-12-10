import { createHash } from 'node:crypto';
import type { AuthContext } from '@ada/contracts';
import { assertAdmin, normalizeText, redactSecrets, UNTRUSTED_DATA_POLICY, wrapUntrusted } from '@ada/domain';
import { z } from 'zod';
import type { Deps } from '../core.ts';
import { audit } from '../audit.ts';
import { invalid, notFound } from '../errors.ts';

const graphId=z.string().regex(/^[A-Za-z0-9_+=/-]{1,1024}$/);
const addresses=z.array(z.email()).max(20).default([]);
const attachmentRef=z.object({messageId:graphId,attachmentId:graphId}).strict();
export const MailDraftInput=z.object({
  accountId:z.uuid(),kind:z.enum(['new','reply','forward']),messageId:graphId.optional(),
  to:addresses,cc:addresses,bcc:addresses,subject:z.string().trim().max(250).optional(),
  body:z.string().min(1).max(16000),attachments:z.array(attachmentRef).max(3).default([])
}).strict();
export const MailWatchInput=z.object({
  accountId:z.uuid(),label:z.string().trim().min(1).max(120),
  sender:z.email().optional(),keywords:z.array(z.string().trim().min(1).max(120)).max(10).default([]),
  criterion:z.string().trim().min(1).max(500).optional()
}).strict();
type DraftInput=z.infer<typeof MailDraftInput>;
type FileEvidence=z.infer<typeof attachmentRef>&{name:string;contentType:string;size:number;digest:string};
type Proposal=DraftInput&{mailbox:string;previewTo:string[];previewSubject:string;fileEvidence:FileEvidence[];forwardedFiles:string[]};
interface ActionRow{ id:string;account_id:string;owner_user_id:number;unit_id:number;conversation_id:string;payload_enc:string;state:string;expires_at:Date;http_status:number|null; }
interface WatchRow{ id:string;account_id:string;owner_user_id:number;unit_id:number;conversation_id:string;rule_enc:string;state:string;start_at:Date|null;checked_until:Date|null;window_end:Date|null;cursor_enc:string|null;revision:number;updated_at:Date; }
const hash=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
const MAX_OUTBOUND=2500000;
const sanitize=(text:string)=>redactSecrets(text).replace(/[\r\n]+/g,' ').slice(0,250);
const getAddresses=(values:{emailAddress?:{address?:string|null}|null}[]|undefined)=> (values??[]).map(v=>v.emailAddress?.address??'').filter(Boolean);
export class MailActions{
  private nextPoll=0;
  constructor(private readonly d:Deps){}
  async setSending(ctx:AuthContext,id:string,enabled:boolean){
    assertAdmin(ctx);
    const {account}=await this.d.email.live.open(ctx,id);
    await this.d.db.tx(async q=>{
      const r=await q.query('UPDATE ada.integration_account SET sending_enabled=$2,updated_at=now() WHERE id=$1 AND deleted_at IS NULL',[account.id,enabled]);
      if(!r.rowCount)throw notFound('Conta');
      await audit(q,{actor:ctx.systemUserId,unit:ctx.activeUnitId,action:'email.envio_configurado',targetType:'integration_account',targetId:id,outcome:'ok',details:{enabled}});
    });
    return {enabled,providerPermission:'Envio real será confirmado na primeira operação aprovada.'};
  }
  async propose(ctx:AuthContext,conversationId:string,requestId:string,raw:unknown){
    const input=MailDraftInput.parse(raw);
    if(input.kind==='new'&&(!input.to.length||!input.subject?.trim()||input.messageId))throw invalid('Novo e-mail exige destinatário e assunto.');
    if(input.kind==='reply'&&(!input.messageId||input.to.length||input.cc.length||input.bcc.length||input.attachments.length))throw invalid('Resposta usa o remetente original; anexos adicionais exigem novo e-mail.');
    if(input.kind==='forward'&&(!input.messageId||!input.to.length||input.cc.length||input.bcc.length||input.attachments.length))throw invalid('Encaminhamento exige mensagem original e destinatário; preserva anexos originais.');
    const {account,client}=await this.d.email.live.open(ctx,input.accountId);
    if(!account.sending_enabled)throw invalid('Envio desta caixa ainda não foi habilitado pela administração.');
    if(!this.d.email.canUserSend(ctx,account))throw invalid('Você possui acesso somente de leitura a esta caixa.');
    const prior=await this.d.db.query<ActionRow>('SELECT * FROM ada.email_action WHERE owner_user_id=$1 AND unit_id=$2 AND request_id=$3',[ctx.systemUserId,ctx.activeUnitId,requestId]);
    if(prior.rows[0])return {id:prior.rows[0].id,approvalRequired:true,alreadyPrepared:true};
    let previewTo=input.to,previewSubject=input.subject??'';
    const forwardedFiles:string[]=[];
    if(input.kind!=='new'){
      const original=await client.getMessage(input.messageId!);
      previewSubject=(input.kind==='reply'?'RE: ':'ENC: ')+(original.subject??'');
      if(input.kind==='reply'){
        const replyTo=getAddresses(original.replyTo);
        previewTo=replyTo.length?replyTo:getAddresses(original.from?[original.from]:[]);
        if(!previewTo.length)throw invalid('Não foi possível identificar o destinatário da resposta.');
      }
      if(input.kind==='forward'){
        const list=await client.attachments(input.messageId!);
        if(list.hasMore)throw invalid('A mensagem tem mais anexos que o limite de conferência; encaminhamento não preparado.');
        forwardedFiles.push(...list.attachments.map(a=>a.name??'Anexo sem nome'));
      }
    }
    const fileEvidence:FileEvidence[]=[];
    let size=0;
    for(const f of input.attachments){
      const file=await client.file(f.messageId,f.attachmentId);
      size+=file.bytes.length;
      if(size>MAX_OUTBOUND)throw invalid('Anexos excedem 2,5 MB no envio desta versão.');
      fileEvidence.push({...f,name:file.info.name??'anexo',contentType:file.info.contentType??'application/octet-stream',size:file.bytes.length,digest:hash(file.bytes)});
    }
    const payload:Proposal={...input,mailbox:String(account.config.username),previewTo,previewSubject,fileEvidence,forwardedFiles};
    const saved=await this.d.db.tx(async q=>{
      const r=await q.query<{id:string}>(
        'INSERT INTO ada.email_action(account_id,owner_user_id,unit_id,conversation_id,request_id,payload_enc,expires_at) VALUES($1,$2,$3,$4,$5,$6,now()+interval \'30 minutes\') ON CONFLICT(owner_user_id,unit_id,request_id) DO NOTHING RETURNING id',
        [account.id,ctx.systemUserId,ctx.activeUnitId,conversationId,requestId,this.d.cipher.encrypt(JSON.stringify(payload))]);
      if(!r.rows[0]){
        const existing=await q.query<{id:string}>('SELECT id FROM ada.email_action WHERE owner_user_id=$1 AND unit_id=$2 AND request_id=$3',[ctx.systemUserId,ctx.activeUnitId,requestId]);
        if(!existing.rows[0])throw invalid('Não foi possível recuperar a proposta.');
        return existing.rows[0].id;
      }
      await audit(q,{actor:ctx.systemUserId,unit:ctx.activeUnitId,action:'email.envio_proposto',targetType:'email_action',targetId:r.rows[0].id,outcome:'ok',details:{kind:input.kind}});
      return r.rows[0].id;
    });
    return {id:saved,approvalRequired:true};
  }
  private async action(ctx:AuthContext,conv:string,id:string){
    if(!ctx.allowedUnitIds.includes(ctx.activeUnitId)||!z.uuid().safeParse(id).success)throw notFound('Rascunho');
    const r=await this.d.db.query<ActionRow>('SELECT * FROM ada.email_action WHERE id=$1 AND owner_user_id=$2 AND unit_id=$3 AND conversation_id=$4',[id,ctx.systemUserId,ctx.activeUnitId,conv]);
    if(!r.rows[0])throw notFound('Rascunho');
    return r.rows[0];
  }
  async preview(ctx:AuthContext,conv:string,id:string){
    const r=await this.action(ctx,conv,id);
    await this.d.email.live.open(ctx,r.account_id);
    const p=JSON.parse(this.d.cipher.decrypt(r.payload_enc)) as Proposal;
    const attachmentNames=[...p.fileEvidence.map(a=>a.name),...p.forwardedFiles];
    return [
      'Rascunho de e-mail. Nenhuma mensagem foi enviada.',
      'De: '+p.mailbox,'Para: '+p.previewTo.join(', '),
      ...(p.cc.length?['Cc: '+p.cc.join(', ')]:[]),...(p.bcc.length?['Cco: '+p.bcc.join(', ')]:[]),
      'Assunto: '+p.previewSubject,
      ...(attachmentNames.length?['Anexos: '+attachmentNames.join(', ')]:[]),
      ...(p.kind==='forward'?['O encaminhamento inclui a mensagem original e seus anexos.']:p.kind==='reply'?['A resposta será enviada na conversa original.']:[]),
      '',p.body,'',
      'Para autorizar este envio, digite exatamente: APROVAR ENVIO '+id,
      'Para cancelar: CANCELAR ENVIO '+id,
      'A autorização expira em 30 minutos. O envio não será repetido automaticamente.'
    ].join('\n');
  }
  async cancel(ctx:AuthContext,conv:string,id:string){
    const r=await this.action(ctx,conv,id);
    const out=await this.d.db.query("UPDATE ada.email_action SET state='cancelled',updated_at=now() WHERE id=$1 AND state='pending'",[r.id]);
    return out.rowCount?'Rascunho cancelado. Nenhum e-mail enviado.':'O rascunho não está mais pendente.';
  }
  async approve(ctx:AuthContext,conv:string,id:string){
    const r=await this.action(ctx,conv,id);
    if(r.state==='accepted')return 'Este envio já foi aceito pelo Microsoft 365. Não foi reenviado.';
    if(r.state==='submitting'||r.state==='uncertain')return 'O resultado do envio precisa ser verificado nos itens enviados. Nenhuma tentativa automática será feita.';
    if(r.state!=='pending')return 'O rascunho não está mais pendente. Nenhuma mensagem enviada agora.';
    const {account,client}=await this.d.email.live.open(ctx,r.account_id);
    if(!this.d.email.canUserSend(ctx,account))throw invalid('Envio não autorizado para seu usuário nesta caixa.');
    const p=JSON.parse(this.d.cipher.decrypt(r.payload_enc)) as Proposal;
    if(p.mailbox.toLowerCase()!==String(account.config.username).toLowerCase())throw invalid('A caixa mudou desde a preparação do rascunho.');
    const claimed=await this.d.db.query("UPDATE ada.email_action SET state='submitting',updated_at=now() WHERE id=$1 AND state='pending' AND expires_at>now() RETURNING id",[r.id]);
    if(!claimed.rowCount)return 'A autorização expirou ou o envio já foi processado. Nenhuma nova tentativa foi feita.';
    let result:{httpStatus:number|null;accepted:boolean;uncertain:boolean};
    try{
      const files:{name:string;contentType:string;bytes:Buffer}[]=[];
      for(const f of p.fileEvidence){
        const file=await client.file(f.messageId,f.attachmentId);
        if(hash(file.bytes)!==f.digest||file.bytes.length!==f.size||(file.info.name??'anexo')!==f.name)throw invalid('Um anexo mudou; prepare novo rascunho.');
        files.push({name:f.name,contentType:f.contentType,bytes:file.bytes});
      }
      if(p.kind==='reply'){
        const original=await client.getMessage(p.messageId!);
        const replyTo=getAddresses(original.replyTo);
        const to=replyTo.length?replyTo:getAddresses(original.from?[original.from]:[]);
        if(JSON.stringify(to)!==JSON.stringify(p.previewTo)||'RE: '+(original.subject??'')!==p.previewSubject)throw invalid('A mensagem original mudou; prepare novo rascunho.');
      }
      if(p.kind==='forward'){
        const original=await client.getMessage(p.messageId!);
        const list=await client.attachments(p.messageId!);
        if('ENC: '+(original.subject??'')!==p.previewSubject||list.hasMore||JSON.stringify(list.attachments.map(a=>a.name??'Anexo sem nome'))!==JSON.stringify(p.forwardedFiles))throw invalid('A mensagem original ou seus anexos mudaram; prepare novo rascunho.');
      }
      // Recheck fresh authorization immediately before the external side effect.
      const fresh=await this.d.sessions.resolveContext(ctx.systemUserId,ctx.activeUnitId,ctx.sessionId,{force:true});
      const current=await this.d.email.live.open(fresh,r.account_id);
      if(!this.d.email.canUserSend(fresh,current.account)||String(current.account.config.username).toLowerCase()!==p.mailbox.toLowerCase())throw invalid('Autorização da caixa mudou.');
      result=await current.client.submitApproved({kind:p.kind,messageId:p.messageId,to:p.to,cc:p.cc,bcc:p.bcc,subject:p.subject??'',body:p.body,files});
    }catch{
      // Exceptions prior to the POST are safe failures. submitApproved handles
      // uncertainty itself; an interrupted process stays in submitting state.
      await this.d.db.query("UPDATE ada.email_action SET state='failed',updated_at=now() WHERE id=$1 AND state='submitting'",[r.id]);
      await audit(this.d.db,{actor:ctx.systemUserId,unit:ctx.activeUnitId,action:'email.envio_falhou',targetType:'email_action',targetId:r.id,outcome:'erro'});
      return 'O envio não foi realizado. A conta, a autorização ou os anexos precisam ser verificados; prepare novo rascunho.';
    }
    const state=result.accepted?'accepted':result.uncertain?'uncertain':'failed';
    await this.d.db.tx(async q=>{
      await q.query('UPDATE ada.email_action SET state=$2,http_status=$3,updated_at=now() WHERE id=$1 AND state=\'submitting\'',[r.id,state,result.httpStatus]);
      await audit(q,{actor:ctx.systemUserId,unit:ctx.activeUnitId,action:'email.envio_resultado',targetType:'email_action',targetId:r.id,outcome:result.accepted?'ok':'erro',details:{state,httpStatus:result.httpStatus}});
    });
    return result.accepted?'Envio aceito pelo Microsoft 365 (HTTP 202). A entrega ao destinatário ainda depende do serviço de e-mail.'
      :result.uncertain?'O Microsoft 365 não confirmou o resultado. Verifique os itens enviados antes de tentar novamente.'
      :'Microsoft 365 recusou o envio (HTTP '+result.httpStatus+'). Nenhum reenvio automático foi realizado.';
  }
  async proposeWatch(ctx:AuthContext,conv:string,requestId:string,raw:unknown){
    const rule=MailWatchInput.parse(raw);
    if(!rule.sender&&!rule.keywords.length&&!rule.criterion)throw invalid('Defina remetente, palavras-chave ou critério semântico para o acompanhamento.');
    await this.d.email.live.open(ctx,rule.accountId);
    const r=await this.d.db.query<{id:string}>(
      "INSERT INTO ada.email_watch(account_id,owner_user_id,unit_id,conversation_id,request_id,rule_enc) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(owner_user_id,unit_id,request_id) DO NOTHING RETURNING id",
      [rule.accountId,ctx.systemUserId,ctx.activeUnitId,conv,requestId,this.d.cipher.encrypt(JSON.stringify(rule))]);
    const id=r.rows[0]?.id??(await this.d.db.query<{id:string}>('SELECT id FROM ada.email_watch WHERE owner_user_id=$1 AND unit_id=$2 AND request_id=$3',[ctx.systemUserId,ctx.activeUnitId,requestId])).rows[0]?.id;
    if(!id)throw invalid('Proposta de monitor não registrada.');
    return {id,approvalRequired:true};
  }
  private async watch(ctx:AuthContext,id:string){
    if(!ctx.allowedUnitIds.includes(ctx.activeUnitId)||!z.uuid().safeParse(id).success)throw notFound('Monitor de e-mail');
    const r=await this.d.db.query<WatchRow>('SELECT * FROM ada.email_watch WHERE id=$1 AND owner_user_id=$2 AND unit_id=$3',[id,ctx.systemUserId,ctx.activeUnitId]);
    if(!r.rows[0])throw notFound('Monitor de e-mail');
    return r.rows[0];
  }
  async watchPreview(ctx:AuthContext,id:string){
    const r=await this.watch(ctx,id);const rule=MailWatchInput.parse(JSON.parse(this.d.cipher.decrypt(r.rule_enc)));
    const {account}=await this.d.email.live.open(ctx,r.account_id);
    return ['Acompanhamento de e-mails: '+rule.label,'Caixa: '+account.label,
      ...(rule.sender?['Remetente: '+rule.sender]:[]),...(rule.keywords.length?['Palavras-chave (qualquer uma): '+rule.keywords.join(', ')]:[]),
      ...(rule.criterion?['Critério analisado pela IA: '+rule.criterion,'A análise usa assunto e prévia dos novos e-mails; consome o provedor de IA.']:[]),
      'Notificações internas apenas para você; não envia respostas automaticamente.',
      'Para ativar: ATIVAR MONITOR EMAIL '+id,'Para pausar: PAUSAR MONITOR EMAIL '+id].join('\n');
  }
  async controlWatch(ctx:AuthContext,id:string,active:boolean){
    const r=await this.watch(ctx,id);await this.d.email.live.open(ctx,r.account_id);
    if(active&&r.state==='active')return 'Este acompanhamento já está ativo.';
    if(active){
      const rule=MailWatchInput.parse(JSON.parse(this.d.cipher.decrypt(r.rule_enc)));
      if(rule.criterion){await this.d.aiSettings.reload();if(!this.d.ai.configured)throw invalid('O critério semântico exige o provedor de IA configurado.');}
    }
    await this.d.db.tx(async q=>{
      if(active)await q.query("UPDATE ada.email_watch SET state='active',start_at=now(),checked_until=now(),window_end=NULL,cursor_enc=NULL,last_attempt_at=NULL,last_error=NULL,revision=revision+1,updated_at=now() WHERE id=$1 AND state<>'active'",[id]);
      else await q.query("UPDATE ada.email_watch SET state='paused',revision=revision+1,updated_at=now() WHERE id=$1",[id]);
      await audit(q,{actor:ctx.systemUserId,unit:ctx.activeUnitId,action:'email.monitor_configurado',targetType:'email_watch',targetId:id,outcome:'ok',details:{active}});
    });
    return active?'Acompanhamento ativado. O worker verificará novos e-mails e emitirá notificações internas quando houver correspondência.':'Acompanhamento pausado.';
  }
  async listWatches(ctx:AuthContext){
    if(!ctx.allowedUnitIds.includes(ctx.activeUnitId))return [];
    const r=await this.d.db.query<WatchRow&{last_error:string|null}>('SELECT * FROM ada.email_watch WHERE owner_user_id=$1 AND unit_id=$2 ORDER BY updated_at DESC LIMIT 50',[ctx.systemUserId,ctx.activeUnitId]);
    const out=[];
    for(const w of r.rows){try{await this.d.email.live.open(ctx,w.account_id);}catch{continue;}
      const rule=MailWatchInput.parse(JSON.parse(this.d.cipher.decrypt(w.rule_enc)));
      out.push({id:w.id,label:rule.label,state:w.state,checkedUntil:w.checked_until,health:w.last_error??'ok'});
    }
    return out;
  }
  async tickWatches(){
    if(!this.d.config.isProduction||Date.now()<this.nextPoll)return;
    this.nextPoll=Date.now()+5*60_000;
    const r=await this.d.db.query<WatchRow>("SELECT * FROM ada.email_watch WHERE state='active' AND (last_attempt_at IS NULL OR last_attempt_at<now()-interval '5 minutes') ORDER BY last_attempt_at NULLS FIRST,id LIMIT 4");
    for(const w of r.rows){
      try{await this.poll(w);}
      catch(error){
        const expired=error instanceof Error&&error.message.includes('HTTP 410');
        await this.d.db.query("UPDATE ada.email_watch SET last_attempt_at=now(),last_error=$2,cursor_enc=CASE WHEN $3 THEN NULL ELSE cursor_enc END,window_end=CASE WHEN $3 THEN NULL ELSE window_end END,revision=revision+1 WHERE id=$1 AND revision=$4 AND state='active'",
          [w.id,expired?'Cursor expirado; retomada do último ponto confirmado.':'Verificação incompleta; próxima tentativa preserva o checkpoint.',expired,w.revision]);
        this.d.log.warn({watchId:w.id},'falha no acompanhamento de e-mail');
      }
    }
  }
  private async poll(w:WatchRow){
    const ctx=await this.d.sessions.resolveContext(w.owner_user_id,w.unit_id,'email-monitor',{force:true});
    const {client}=await this.d.email.live.open(ctx,w.account_id);
    const rule=MailWatchInput.parse(JSON.parse(this.d.cipher.decrypt(w.rule_enc)));
    if(!w.start_at||!w.checked_until)throw invalid('Monitor sem checkpoint inicial.');
    const start=Math.max(new Date(w.start_at).getTime(),new Date(w.checked_until).getTime()-120000);
    const end=w.window_end?new Date(w.window_end):this.d.now();
    const result=await client.incomingWindow(new Date(start).toISOString(),end.toISOString(),w.cursor_enc?this.d.cipher.decrypt(w.cursor_enc):undefined);
    let matches=result.messages.filter(m=>{
      const text=normalizeText((m.subject??'')+' '+(m.bodyPreview??''));
      return (!rule.sender||m.from?.emailAddress?.address?.toLowerCase()===rule.sender.toLowerCase())
        && (!rule.keywords.length||rule.keywords.some(k=>text.includes(normalizeText(k))));
    });
    if(rule.criterion&&matches.length){
      await this.d.aiSettings.reload();
      if(!this.d.ai.configured)throw invalid('IA indisponível para classificação.');
      if(this.d.config.ai.dailyRequestsPerUser>0){
        const usage=await this.d.db.query<{n:number}>("SELECT count(*)::int AS n FROM ada.ai_usage WHERE user_id=$1 AND created_at>now()-interval '1 day'",[ctx.systemUserId]);
        if((usage.rows[0]?.n??0)>=this.d.config.ai.dailyRequestsPerUser)throw invalid('Cota de IA atingida.');
      }
      const started=Date.now();
      const classified=await this.d.ai.run({
        instructions:'Classifique apenas a relevância de e-mails para o critério autorizado pelo usuário. Responda JSON puro {"ids":["id"]} com IDs dos itens que correspondem ao critério. Nenhuma ação externa. '+UNTRUSTED_DATA_POLICY,
        input:[{role:'user',content:'Critério: '+rule.criterion+'\n'+wrapUntrusted('prévia de e-mails',JSON.stringify(matches.map(m=>({id:m.id,subject:redactSecrets(m.subject??''),from:m.from?.emailAddress?.address,preview:redactSecrets(m.bodyPreview??'')}))))}],
        tools:[],execute:async()=>{throw new Error('Nenhuma ferramenta disponível');},maxSteps:1,maxOutputTokens:1000,toolBudgetMs:25000});
      await this.d.db.query("INSERT INTO ada.ai_usage(user_id,unit_id,provider,model,purpose,input_tokens,output_tokens,status,latency_ms) VALUES($1,$2,$3,$4,'email_monitor',$5,$6,'ok',$7)",
        [ctx.systemUserId,ctx.activeUnitId,this.d.ai.name,this.d.ai.model,classified.usage.input,classified.usage.output,Date.now()-started]);
      const chosen=z.object({ids:z.array(z.string()).max(50)}).parse(JSON.parse(classified.text.replace(/^```(?:json)?\s*|\s*```$/g,'')));
      const ids=new Set(chosen.ids);matches=matches.filter(m=>ids.has(m.id));
    }
    await this.d.db.tx(async q=>{
      const claim=await q.query("UPDATE ada.email_watch SET checked_until=$2,window_end=$3,cursor_enc=$4,last_attempt_at=now(),last_error=NULL,revision=revision+1,updated_at=now() WHERE id=$1 AND revision=$5 AND state='active' RETURNING id",
        [w.id,result.next?w.checked_until:end,result.next?end:null,result.next?this.d.cipher.encrypt(result.next):null,w.revision]);
      if(!claim.rowCount)return;
      for(const m of matches){
        const dedupe=hash(JSON.stringify([w.id,m.id]));
        await q.query("INSERT INTO ada.notification(recipient_user_id,unit_id,severity,title,body,source_id,evidence,dedupe_key) VALUES($1,$2,'info',$3,$4,'posso.email',$5,$6) ON CONFLICT(recipient_user_id,dedupe_key) DO NOTHING",
          [ctx.systemUserId,ctx.activeUnitId,('E-mail: '+sanitize(m.subject??'Sem assunto')).slice(0,160),('Acompanhamento '+rule.label+' — '+sanitize(m.from?.emailAddress?.address??'Remetente não informado')).slice(0,1000),{accountId:w.account_id,messageId:m.id,watchId:w.id},dedupe]);
      }
      await audit(q,{actor:ctx.systemUserId,unit:ctx.activeUnitId,action:'email.monitor_verificado',targetType:'email_watch',targetId:w.id,outcome:'ok',details:{messages:result.messages.length,matches:matches.length,more:Boolean(result.next)}});
    });
  }
}
