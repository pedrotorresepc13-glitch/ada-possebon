import { loadConfig,createDeps } from '../../apps/api/src/core.ts';
import { assertAdmin } from '@ada/domain';

const [accountId,actorArg,unitArg,targetArg,expectedLogin,mailbox]=process.argv.slice(2);
const actorId=Number(actorArg),unitId=Number(unitArg),targetId=Number(targetArg);
if(!accountId||!Number.isSafeInteger(actorId)||actorId<1||!Number.isSafeInteger(unitId)||unitId<1||!Number.isSafeInteger(targetId)||targetId<1||!expectedLogin||!mailbox)throw new Error('Argumentos inválidos.');
const cfg=loadConfig();
if(!cfg.isProduction||cfg.db.driver!=='pg'||process.getuid?.()===0)throw new Error('Execute como usuário de serviço em produção.');
const d=await createDeps(cfg);
try{
  const ctx=await d.sessions.resolveContext(actorId,unitId,'email-acl-ssh',{force:true});
  const target=await d.sessions.resolveContext(targetId,unitId,'email-acl-ssh-target',{force:true});
  assertAdmin(ctx);assertAdmin(target);
  if(ctx.identitySource!=='possebon'||target.identitySource!=='possebon'||target.login!==expectedLogin||ctx.activeUnitId!==unitId||target.activeUnitId!==unitId)throw new Error('Identidade ou unidade divergente.');
  const {account}=await d.email.live.open(ctx,accountId);
  if(String(account.config.username).toLowerCase()!==mailbox.toLowerCase())throw new Error('Caixa divergente.');
  if(!d.email.canUserSend(ctx,account))throw new Error('Autorização original de envio divergente.');
  await d.email.grantReadOnly(ctx,accountId,targetId);
  const accounts=await d.email.live.accounts(target);
  const granted=accounts.find(a=>a.id===accountId);
  if(!granted||granted.sendingEnabled)throw new Error('Não foi possível confirmar leitura sem envio.');
  if(!(await d.email.live.accounts(ctx)).find(a=>a.id===accountId)?.sendingEnabled)throw new Error('Autorização original de envio não confirmada.');
  console.log('LEITURA ADMIN: LIBERADA');
  console.log('ENVIO ADMIN: BLOQUEADO');
  console.log('ACESSO ORIGINAL PEDRO: PRESERVADO');
  console.log('NENHUMA OUTRA CAIXA OU USUARIO LIBERADO. NENHUM EMAIL ENVIADO.');
}finally{await d.db.close();}
