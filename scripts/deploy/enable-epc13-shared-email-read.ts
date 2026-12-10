import { loadConfig,createDeps } from '../../apps/api/src/core.ts';
import { assertAdmin } from '@ada/domain';

const config=loadConfig();
if(!config.isProduction||config.db.driver!=='pg'||process.getuid?.()===0)throw new Error('Execute com o usuário de serviço em produção.');
const d=await createDeps(config);
try{
  const id='08bb4ba9-5c2e-4842-879f-6d04e145c7fe';
  const ctx=await d.sessions.resolveContext(230,3,'email-unit-read-ssh',{force:true});
  assertAdmin(ctx);
  if(ctx.identitySource!=='possebon'||ctx.activeUnitId!==3||ctx.login!=='pedro.torres')throw new Error('Identidade divergente.');
  const {account}=await d.email.live.open(ctx,id);
  if(account.unit_id!==3||account.config.username!=='consorcioepc13@consorcioepc13.com.br')throw new Error('Caixa divergente.');
  if(JSON.stringify(account.config.graph_send_user_ids)!=='[230]'||JSON.stringify(account.config.graph_send_group_ids)!=='[]'||!d.email.canUserSend(ctx,account))throw new Error('ACL original de envio divergente. Não alterada.');
  await d.email.setUnitRead(ctx,id,true);
  const current=(await d.email.live.open(ctx,id)).account;
  if(current.config.graph_read_unit_users!==true||!d.email.canUserSend(ctx,current)||JSON.stringify(current.config.graph_send_user_ids)!=='[230]'||JSON.stringify(current.config.graph_send_group_ids)!=='[]')throw new Error('Validação da configuração falhou.');
  console.log('LEITURA COMPARTILHADA EPC13: ATIVA');
  console.log('ENVIO: SOMENTE PEDRO (ID 230)');
  for(const userId of [1,4]){
    try{
      const target=await d.sessions.resolveContext(userId,3,'email-unit-read-verify',{force:true});
      const entry=(await d.email.live.accounts(target)).find(a=>a.id===id);
      console.log('USUARIO',userId,'LEITURA:',Boolean(entry),'ENVIO:',Boolean(entry?.sendingEnabled));
      if(!entry||entry.sendingEnabled)process.exitCode=1;
    }catch{
      console.log('USUARIO',userId,'SEM CONTEXTO POSSO VALIDO');
      process.exitCode=1;
    }
  }
  console.log('OUTRAS UNIDADES E CAIXAS: SEM ALTERACOES. NENHUM EMAIL ENVIADO.');
}finally{await d.db.close();}
