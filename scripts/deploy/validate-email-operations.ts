import { z } from 'zod';
import { assertAdmin } from '@ada/domain';
import { loadConfig, createDeps } from '../../apps/api/src/core.ts';

const args=z.object({accountId:z.uuid(),userId:z.coerce.number().int().positive(),unitId:z.coerce.number().int().positive(),mailbox:z.email(),enable:z.enum(['read-only','enable-send'])}).parse({
  accountId:process.argv[2],userId:process.argv[3],unitId:process.argv[4],mailbox:process.argv[5],enable:process.argv[6]
});
const config=loadConfig();
if(!config.isProduction||config.db.driver!=='pg'||process.getuid?.()===0)throw new Error('Execute com o ambiente e usuário de serviço da POSSO.');
const d=await createDeps(config);
try{
  const ctx=await d.sessions.resolveContext(args.userId,args.unitId,'mail-operations-validation',{force:true});
  assertAdmin(ctx);
  if(ctx.identitySource!=='possebon'||ctx.activeUnitId!==args.unitId)throw new Error('Identidade ou unidade inválida.');
  const {account,client}=await d.email.live.open(ctx,args.accountId);
  if(String(account.config.username).toLowerCase()!==args.mailbox.toLowerCase())throw new Error('A caixa cadastrada diverge do alvo autorizado.');
  console.log('CAIXA CADASTRADA E ACL: OK');
  console.log('CREDENCIAL EXISTENTE: REUTILIZADA');
  const inbox=await client.list({folder:'inbox',limit:10});
  console.log('INBOX DIRETO: OK; mensagens retornadas:',inbox.messages.length);
  const all=await d.email.live.list(ctx,{accountId:account.id,limit:5});
  console.log('HISTORICO DIRETO: OK; mensagens retornadas:',all.messages.length,'mais paginas:',all.hasMore);
  if(all.continuation){
    const more=await d.email.live.list(ctx,{accountId:account.id,continuation:all.continuation});
    console.log('CONTINUACAO DO HISTORICO: OK; mensagens retornadas:',more.messages.length);
  }
  const search=await d.email.live.list(ctx,{accountId:account.id,query:'contrato',limit:5});
  console.log('PESQUISA REAL: OK; mensagens retornadas:',search.messages.length);
  const original=inbox.messages.find(m=>m.hasAttachments)??inbox.messages[0];
  if(original){
    const message=await d.email.live.read(ctx,{accountId:account.id,messageId:original.id});
    console.log('LEITURA DA MENSAGEM: OK; caracteres:',message.body.totalCharacters);
    const attachments=await client.attachments(original.id);
    console.log('LISTAGEM DE ANEXOS: OK; quantidade:',attachments.attachments.length);
    const file=attachments.attachments.find(a=>a['@odata.type']==='#microsoft.graph.fileAttachment'&&(a.size??0)<=10*1024*1024);
    if(file){
      const downloaded=await d.email.live.download(ctx,{accountId:account.id,messageId:original.id,attachmentId:file.id});
      console.log('DOWNLOAD DE ANEXO REAL: OK; bytes:',downloaded.bytes.length);
      const ext=downloaded.name.split('.').at(-1)?.toLowerCase();
      if(ext&&['pdf','docx','xlsx','txt','csv','tsv','log','md','json','xml'].includes(ext)){
        try{
          const extracted=await d.email.live.attachmentText(ctx,{accountId:account.id,messageId:original.id,attachmentId:file.id});
          console.log('EXTRACAO DE ANEXO REAL: OK; caracteres:',extracted.body.totalCharacters);
        }catch{console.log('EXTRACAO DE ANEXO REAL: A VALIDAR (extrator ou arquivo).');}
      }else console.log('EXTRACAO DE ANEXO REAL: A VALIDAR (formato).');
    }else console.log('DOWNLOAD REAL: sem arquivo elegivel na amostra.');
  }else console.log('LEITURA INDIVIDUAL E ANEXOS: sem mensagem na amostra.');
  const synced=await d.db.query<{last_sync_at:Date|null;status:string;count:number}>(
    "SELECT a.last_sync_at,a.status,(SELECT count(*)::int FROM ada.audit_event e WHERE e.target_id=a.id::text AND e.action='email.graph_sincronizado' AND e.outcome='ok') AS count FROM ada.integration_account a WHERE a.id=$1",[account.id]);
  console.log('SINCRONIZACAO:',JSON.stringify(synced.rows[0]));
  if(args.enable==='enable-send'){
    await d.email.actions.setSending(ctx,account.id,true);
    console.log('ENVIO HABILITADO NA POSSO: OK (Microsoft 365 ainda deve confirmar o primeiro envio aprovado).');
  }
  console.log('NENHUM EMAIL ENVIADO. NENHUMA OUTRA CAIXA CONSULTADA.');
}catch(error){
  console.error('VALIDACAO INTERROMPIDA:',error instanceof Error?error.message.slice(0,300):'falha desconhecida');
  process.exitCode=1;
}finally{await d.db.close();}
