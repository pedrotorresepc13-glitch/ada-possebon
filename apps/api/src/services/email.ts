import tls from 'node:tls';
import type { AuthContext } from '@ada/contracts';
import { assertAdmin, assertSafeUrl, redactSecrets } from '@ada/domain';
import { z } from 'zod';
import type { Deps } from '../core.ts';
import { audit } from '../audit.ts';
import { invalid, notFound } from '../errors.ts';
import { graphMailPage, GraphDeltaExpiredError } from './graph-mail.ts';
import { GraphLiveService } from './graph-live.ts';
import { MailActions } from './mail-actions.ts';

export const EmailAccountInput = z
  .object({
    kind: z.enum(['email_imap', 'email_gmail', 'email_graph']),
    label: z.string().trim().min(1).max(120),
    unit_id: z.number().int().positive(),
    allowed_user_ids: z.array(z.number().int().positive()).max(500).default([]),
    allowed_group_ids: z.array(z.number().int().positive()).max(100).default([]),
    config: z
      .object({
        host: z.string().trim().max(255).optional(),
        port: z.number().int().min(1).max(65535).optional(),
        username: z.string().trim().max(255).optional(),
        folders: z.array(z.string().max(120)).max(20).default(['INBOX']),
        attachments: z.enum(['nao_indexar', 'somente_texto']).default('nao_indexar'),
        tenant: z.string().max(120).optional(),
        graph_sync: z.boolean().optional(),
        graph_auth: z.enum(['delegated', 'app_only']).optional(),
        graph_client_id: z.uuid().optional(),
        graph_send_user_ids: z.array(z.number().int().positive()).max(500).optional(),
        graph_send_group_ids: z.array(z.number().int().positive()).max(100).optional()
      })
      .strict(),
    /** Senha de app ou token OAuth. Gravado cifrado; nunca retornado. */
    secret: z.string().min(1).max(4000).optional()
  })
  .strict();

interface AccountRow {
  id: string;
  kind: string;
  label: string;
  unit_id: number;
  allowed_user_ids: number[];
  allowed_group_ids: number[];
  config: Record<string, unknown>;
  secret_enc: string | null;
  status: string;
  sending_enabled: boolean;
  last_test_at: Date | null;
  last_test_result: string | null;
  last_sync_at: Date | null;
  watermark: string | null;
  created_at: Date;
  updated_at: Date;
}

/** Representação pública: credenciais nunca saem do servidor. */
function publicView(r: AccountRow) {
  return {
    id: r.id,
    kind: r.kind,
    label: r.label,
    unitId: r.unit_id,
    allowedUserIds: r.allowed_user_ids,
    allowedGroupIds: r.allowed_group_ids,
    config: r.config,
    hasSecret: Boolean(r.secret_enc),
    status: r.status,
    sendingEnabled: r.sending_enabled,
    lastTestAt: r.last_test_at,
    lastTestResult: r.last_test_result,
    lastSyncAt: r.last_sync_at,
    sync: r.kind === 'email_graph' && r.config.graph_sync === true
      ? 'Microsoft Graph: sincronização incremental da caixa de entrada habilitada.'
      : 'Sincronização não habilitada para esta conta.',
    sending: r.sending_enabled ? 'Envio disponível mediante revisão e confirmação explícita.' : 'Envio externo desabilitado para esta conta.'
  };
}

/** Teste de conexão IMAP real (TLS 993): saudação, LOGIN e LOGOUT. Não lê mensagens. */
export function imapLoginTest(host: string, port: number, username: string, password: string, timeoutMs = 10000): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port, servername: host, timeout: timeoutMs });
    let buf = '';
    let stage = 0;
    const quote = (s: string) => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    const done = (err: Error | null, msg?: string) => {
      sock.destroy();
      if (err) reject(err);
      else resolve(msg!);
    };
    sock.on('timeout', () => done(new Error('Tempo limite na conexão IMAP')));
    sock.on('error', (e) => done(new Error('Falha de conexão IMAP: ' + e.message)));
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      if (stage === 0 && /^\* OK/m.test(buf)) {
        stage = 1;
        buf = '';
        sock.write(`a1 LOGIN ${quote(username)} ${quote(password)}\r\n`);
      } else if (stage === 1 && /^a1 (OK|NO|BAD)/m.test(buf)) {
        if (/^a1 OK/m.test(buf)) {
          stage = 2;
          sock.write('a2 LOGOUT\r\n');
          done(null, 'Conexão TLS e autenticação IMAP bem-sucedidas.');
        } else done(new Error('Servidor IMAP recusou as credenciais.'));
      }
    });
  });
}

export class EmailService {
  private nextGraphPoll = 0;
  readonly live: GraphLiveService;
  readonly actions: MailActions;
  constructor(private readonly d: Deps) { this.live = new GraphLiveService(d); this.actions=new MailActions(d); }

  private cacheKey(id: string) { return 'mail:graph:' + id; }

  async syncGraph(ctx: AuthContext, id: string) {
    assertAdmin(ctx);
    const account = await this.row(id);
    if (!ctx.allowedUnitIds.includes(account.unit_id)) throw notFound('Conta');
    const appOnly = account.config.graph_auth === 'app_only';
    const storedSecret = account.secret_enc ? this.d.cipher.decrypt(account.secret_enc) : '';
    const clientId = appOnly ? String(account.config.graph_client_id ?? '') : process.env.POSSO_GRAPH_CLIENT_ID;
    const clientSecret = appOnly ? storedSecret : process.env.POSSO_GRAPH_CLIENT_SECRET;
    if (account.kind !== 'email_graph' || account.config.graph_sync !== true || !account.secret_enc || !clientId || !clientSecret) {
      throw invalid('Conta Microsoft Graph ainda sem configuração de sincronização.');
    }
    const input = {
      tenant: String(account.config.tenant ?? ''), clientId, clientSecret,
      ...(appOnly ? { mailbox: String(account.config.username ?? '') } : { refreshToken: storedSecret })
    };
    let reset=false;
    let page;
    try { page=await graphMailPage({...input,cursor:account.watermark?this.d.cipher.decrypt(account.watermark):undefined}); }
    catch(err) {
      if(!(err instanceof GraphDeltaExpiredError)||!account.watermark)throw err;
      page=await graphMailPage(input);reset=true;
    }
    return this.d.db.tx(async q => {
      const row = (await q.query<AccountRow>(
        'SELECT * FROM ada.integration_account WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [id]
      )).rows[0];
      if (!row || row.watermark !== account.watermark || row.secret_enc !== account.secret_enc) {
        throw invalid('A conta mudou durante a leitura. Atualize e tente novamente.');
      }
      const key = this.cacheKey(id);
      const saved = (await q.query<{ value: { encrypted: string } }>('SELECT value FROM ada.app_setting WHERE key=$1', [key])).rows[0];
      type Entry = { id: string; subject: string; excerpt: string; receivedAt: string | null };
      const existing: Entry[] = saved && !reset ? JSON.parse(this.d.cipher.decrypt(saved.value.encrypted)) : [];
      const messages = new Map(existing.map(entry => [entry.id, entry]));
      for (const message of page.messages) {
        if (message['@removed']) { messages.delete(message.id); continue; }
        const previous = messages.get(message.id);
        messages.set(message.id, {
          id: message.id,
          subject: message.subject === undefined ? previous?.subject ?? '' : redactSecrets(message.subject ?? '').slice(0, 300),
          excerpt: message.bodyPreview === undefined ? previous?.excerpt ?? '' : redactSecrets(message.bodyPreview ?? '').slice(0, 800),
          receivedAt: message.receivedDateTime === undefined ? previous?.receivedAt ?? null : message.receivedDateTime
        });
      }
      const entries = [...messages.values()].sort((a, b) => Date.parse(b.receivedAt ?? '1970-01-01') -
        Date.parse(a.receivedAt ?? '1970-01-01')).slice(0, 200);
      await q.query(
        `INSERT INTO ada.app_setting(key,value,updated_by) VALUES($1,$2,$3)
         ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`,
        [key, { encrypted: this.d.cipher.encrypt(JSON.stringify(entries)) }, ctx.systemUserId]
      );
      await q.query(`UPDATE ada.integration_account SET watermark=$2, secret_enc=$3,
        last_sync_at=now(),updated_at=now(),status='ativo' WHERE id=$1`, [id,
        this.d.cipher.encrypt(page.cursor), this.d.cipher.encrypt(appOnly ? storedSecret : (page.refreshToken ?? storedSecret))]);
      await audit(q, {actor:ctx.systemUserId,unit:account.unit_id,action:'email.graph_sincronizado',
        targetType:'integration_account',targetId:id,outcome:'ok',details:{changed:page.messages.length,reset}});
      return { synchronized: page.messages.length, stored: entries.length };
    });
  }

  async tickGraph() {
    if (!this.d.config.isProduction || Date.now() < this.nextGraphPoll) return;
    this.nextGraphPoll = Date.now() + 5 * 60_000;
    const result = await this.d.db.query<{ id: string; unit_id: number; created_by: number }>(
      `SELECT id,unit_id,created_by FROM ada.integration_account
       WHERE deleted_at IS NULL AND kind='email_graph' AND config->>'graph_sync'='true' AND secret_enc IS NOT NULL
         AND (config->>'graph_auth'='app_only' OR $1::boolean)
         AND updated_at < now()-interval '5 minutes'
       ORDER BY updated_at,id LIMIT 4`, [Boolean(process.env.POSSO_GRAPH_CLIENT_ID && process.env.POSSO_GRAPH_CLIENT_SECRET)]
    );
    for (const account of result.rows) {
      try {
        const ctx = await this.d.sessions.resolveContext(account.created_by, account.unit_id, 'graph-mail-sync', { force: true });
        await this.syncGraph(ctx, account.id);
      } catch {
        await this.d.db.query(`UPDATE ada.integration_account SET updated_at=now()
          WHERE id=$1 AND deleted_at IS NULL`, [account.id]);
        this.d.log.warn({ accountId: account.id }, 'falha ao sincronizar caixa Microsoft Graph');
      }
    }
  }

  async readGraph(ctx: AuthContext, id: string) {
    const account = await this.row(id);
    if (account.kind !== 'email_graph' || account.config.graph_sync !== true || !this.canUserRead(ctx, account)) throw notFound('Conta');
    const result = await this.d.db.query<{ value: { encrypted: string } }>(
      'SELECT value FROM ada.app_setting WHERE key=$1', [this.cacheKey(id)]
    );
    return { account: account.label, messages: result.rows[0]
      ? JSON.parse(this.d.cipher.decrypt(result.rows[0].value.encrypted)) as unknown : [] };
  }

  async readableGraphAccounts(ctx: AuthContext) {
    if (!ctx.allowedUnitIds.includes(ctx.activeUnitId)) return [];
    const result = await this.d.db.query<{ id: string; label: string; last_sync_at: Date | null }>(
      `SELECT id,label,last_sync_at FROM ada.integration_account
       WHERE deleted_at IS NULL AND kind='email_graph' AND config->>'graph_sync'='true'
         AND unit_id=$1 AND ($2=ANY(allowed_user_ids) OR allowed_group_ids && $3::int[]
           OR ($4::boolean AND config->>'graph_auth'='app_only' AND config->'graph_read_unit_users'='true'::jsonb))
       ORDER BY label,id LIMIT 100`, [ctx.activeUnitId, ctx.systemUserId, ctx.groups.map(group => group.id), this.unitReadEligible(ctx)]
    );
    return result.rows;
  }

  async list() {
    const r = await this.d.db.query<AccountRow>(`SELECT * FROM ada.integration_account WHERE deleted_at IS NULL ORDER BY created_at DESC`);
    return r.rows.map(publicView);
  }

  private async row(id: string): Promise<AccountRow> {
    if (!z.uuid().safeParse(id).success) throw notFound('Conta');
    const r = await this.d.db.query<AccountRow>(`SELECT * FROM ada.integration_account WHERE id = $1 AND deleted_at IS NULL`, [id]);
    if (!r.rows[0]) throw notFound('Conta');
    return r.rows[0];
  }

  async create(ctx: AuthContext, input: unknown) {
    const p = EmailAccountInput.safeParse(input);
    if (!p.success) throw invalid('Conta inválida.', p.error.issues);
    if (!ctx.allowedUnitIds.includes(p.data.unit_id)) throw invalid('Unidade fora do seu escopo.');
    if (p.data.config.graph_auth === 'app_only' && (p.data.kind !== 'email_graph' ||
        p.data.config.graph_sync !== true || !p.data.config.graph_client_id ||
        !z.email().safeParse(p.data.config.username).success || !p.data.secret)) {
      throw invalid('A conta Graph application-only exige caixa, client ID, tenant e segredo do aplicativo.');
    }
    if (p.data.config.graph_sync && (p.data.kind !== 'email_graph' ||
        !z.uuid().safeParse(p.data.config.tenant).success || !p.data.secret)) {
      throw invalid('A sincronização Graph exige tenant Microsoft e credencial válida.');
    }
    if (p.data.kind === 'email_imap' && p.data.config.host) assertSafeUrl(`https://${p.data.config.host}/`);
    const configured = p.data.kind === 'email_imap' ? Boolean(p.data.config.host && p.data.config.username && p.data.secret)
      : p.data.kind === 'email_graph' && p.data.config.graph_sync === true &&
        z.uuid().safeParse(p.data.config.tenant).success && Boolean(p.data.secret);
    const r = await this.d.db.query<AccountRow>(
      `INSERT INTO ada.integration_account (kind, label, unit_id, allowed_user_ids, allowed_group_ids, config, secret_enc, status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [
        p.data.kind, p.data.label, p.data.unit_id, p.data.allowed_user_ids, p.data.allowed_group_ids, p.data.config.graph_auth==='app_only' ? {...p.data.config,graph_send_user_ids:p.data.config.graph_send_user_ids??[ctx.systemUserId],graph_send_group_ids:p.data.config.graph_send_group_ids??[]} : p.data.config,
        p.data.secret ? this.d.cipher.encrypt(p.data.secret) : null, configured ? 'configurado_nao_validado' : 'nao_configurado', ctx.systemUserId
      ]
    );
    await audit(this.d.db, { actor: ctx.systemUserId, unit: ctx.activeUnitId, action: 'email.conta_criada', targetType: 'integration_account', targetId: r.rows[0]!.id, outcome: 'ok', details: { kind: p.data.kind } });
    return publicView(r.rows[0]!);
  }

  async test(ctx: AuthContext, id: string) {
    const a = await this.row(id);
    if(!ctx.allowedUnitIds.includes(a.unit_id)||(a.kind==='email_graph'&&a.config.graph_auth==='app_only'&&!this.canUserRead(ctx,a)))throw notFound('Conta');
    let ok = false;
    let message: string;
    if (a.kind === 'email_graph' && a.config.graph_auth === 'app_only') {
      try { await this.live.test(ctx,id); ok=true; message='Microsoft Graph: acesso real à caixa autorizado.'; }
      catch (err) { message=(err as Error).message; }
    } else if (a.kind !== 'email_imap') {
      message = 'OAuth (Gmail/Microsoft Graph) requer registro de aplicativo e consentimento do provedor; ainda não configurado.';
    } else if (!a.secret_enc || !a.config.host || !a.config.username) {
      message = 'Conta não configurada: informe servidor, usuário e senha de aplicativo.';
    } else {
      try {
        message = await imapLoginTest(String(a.config.host), Number(a.config.port ?? 993), String(a.config.username), this.d.cipher.decrypt(a.secret_enc));
        ok = true;
      } catch (err) {
        message = (err as Error).message;
      }
    }
    await this.d.db.query(
      `UPDATE ada.integration_account SET last_test_at = now(), last_test_result = $2, status = CASE WHEN $3 AND kind='email_graph' THEN 'ativo' WHEN $3 THEN 'configurado_nao_validado' WHEN status = 'nao_configurado' THEN status ELSE 'erro' END, updated_at = now() WHERE id = $1`,
      [id, message, ok]
    );
    await audit(this.d.db, { actor: ctx.systemUserId, unit: ctx.activeUnitId, action: 'email.teste_conexao', targetType: 'integration_account', targetId: id, outcome: ok ? 'ok' : 'erro' });
    return { ok, message };
  }

  async remove(ctx: AuthContext, id: string) {
    const account=await this.row(id);
    if(!ctx.allowedUnitIds.includes(account.unit_id))throw notFound('Conta');
    await this.d.db.tx(async q => {
      await q.query(`UPDATE ada.integration_account SET deleted_at = now(), secret_enc = NULL, watermark = NULL, sending_enabled=false, status = 'desabilitado' WHERE id = $1`, [id]);
      await q.query('DELETE FROM ada.app_setting WHERE key=$1', [this.cacheKey(id)]);
      await q.query("UPDATE ada.email_action SET state='cancelled',updated_at=now() WHERE account_id=$1 AND state='pending'",[id]);
      await q.query("UPDATE ada.email_watch SET state='paused',revision=revision+1,updated_at=now() WHERE account_id=$1 AND state='active'",[id]);
    });
    await audit(this.d.db, { actor: ctx.systemUserId, unit: ctx.activeUnitId, action: 'email.conta_removida', targetType: 'integration_account', targetId: id, outcome: 'ok' });
  }

  /** Freeze a legacy account's existing send ACL before granting additional read access.
   * Only an authorized administrator can grant a named, active unit member access.
   */
  async grantReadOnly(ctx:AuthContext,id:string,userId:number){
    assertAdmin(ctx);
    if(!z.number().int().positive().safeParse(userId).success)throw invalid('Usuário inválido.');
    const target=await this.d.sessions.resolveContext(userId,ctx.activeUnitId,'email-read-acl',{force:true});
    if(target.activeUnitId!==ctx.activeUnitId||target.identitySource!==ctx.identitySource)throw invalid('Usuário fora da unidade.');
    return this.d.db.tx(async q=>{
      const a=(await q.query<AccountRow>('SELECT * FROM ada.integration_account WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[z.uuid().parse(id)])).rows[0];
      if(!a||a.kind!=='email_graph'||a.config.graph_auth!=='app_only'||a.config.graph_sync!==true||!this.canUserRead(ctx,a))throw notFound('Conta');
      const config={...a.config,
        graph_send_user_ids:a.config.graph_send_user_ids??(a.config.graph_read_unit_users===true?[]:a.allowed_user_ids),
        graph_send_group_ids:a.config.graph_send_group_ids??(a.config.graph_read_unit_users===true?[]:a.allowed_group_ids)};
      const readers=[...new Set([...a.allowed_user_ids,userId])];
      const updated={...a,allowed_user_ids:readers,config};
      if(this.canUserSend(target,{...updated,sending_enabled:true}))throw invalid('Usuário já possui autorização de envio; revise essa autorização separadamente.');
      if(!this.canUserRead(target,updated))throw invalid('Não foi possível confirmar a autorização de leitura.');
      if(readers.length>500)throw invalid('Limite de usuários da conta atingido.');
      await q.query('UPDATE ada.integration_account SET allowed_user_ids=$2,config=$3,updated_at=now() WHERE id=$1',[a.id,readers,config]);
      await audit(q,{actor:ctx.systemUserId,unit:ctx.activeUnitId,action:'email.leitura_autorizada',targetType:'integration_account',targetId:a.id,outcome:'ok',details:{recipientUserId:userId,readOnly:true}});
      return {id:a.id,userId,read:true,send:false};
    });
  }

  /** Shared read policy is deliberately limited to genuine POSSEBON identities
   * already authorized for the assistant, in the account's active unit. */
  unitReadEligible(ctx:AuthContext):boolean{
    const {access,admin}=this.d.config.programs;
    return ctx.identitySource==='possebon' && ctx.allowedUnitIds.includes(ctx.activeUnitId)
      && (!access || Boolean(ctx.programs[access] || ctx.programs[admin]));
  }

  async setUnitRead(ctx:AuthContext,id:string,enabled:boolean){
    assertAdmin(ctx);
    if(!this.unitReadEligible(ctx))throw invalid('Identidade POSSEBON não autorizada.');
    return this.d.db.tx(async q=>{
      const a=(await q.query<AccountRow>('SELECT * FROM ada.integration_account WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[z.uuid().parse(id)])).rows[0];
      if(!a||a.kind!=='email_graph'||a.config.graph_auth!=='app_only'||a.config.graph_sync!==true||!a.secret_enc||!this.canUserRead(ctx,a))throw notFound('Conta');
      // Preserve explicitly authorized senders; never derive send permission from the shared read flag.
      const users=z.array(z.number().int().positive()).parse(a.config.graph_send_user_ids??(a.config.graph_read_unit_users===true?[]:a.allowed_user_ids));
      const groups=z.array(z.number().int().positive()).parse(a.config.graph_send_group_ids??(a.config.graph_read_unit_users===true?[]:a.allowed_group_ids));
      const config={...a.config,graph_send_user_ids:users,graph_send_group_ids:groups,graph_read_unit_users:enabled};
      await q.query('UPDATE ada.integration_account SET config=$2,updated_at=now() WHERE id=$1',[a.id,config]);
      await audit(q,{actor:ctx.systemUserId,unit:ctx.activeUnitId,action:'email.leitura_unidade_configurada',targetType:'integration_account',targetId:a.id,outcome:'ok',details:{enabled,readOnly:true}});
      return {id:a.id,unitId:a.unit_id,sharedRead:enabled};
    });
  }

  canUserSend(ctx:AuthContext,a:{unit_id:number;allowed_user_ids:number[];allowed_group_ids:number[];kind?:string;config:Record<string,unknown>;sending_enabled:boolean}):boolean{
    if(!a.sending_enabled||!this.canUserRead(ctx,a))return false;
    // Legacy accounts keep their existing ACL until an administrator explicitly
    // separates read and send; new accounts receive an explicit send ACL.
    const users=z.array(z.number().int().positive()).safeParse(a.config.graph_send_user_ids??(a.config.graph_read_unit_users===true?[]:a.allowed_user_ids));
    const groups=z.array(z.number().int().positive()).safeParse(a.config.graph_send_group_ids??(a.config.graph_read_unit_users===true?[]:a.allowed_group_ids));
    return users.success&&groups.success&&(users.data.includes(ctx.systemUserId)||ctx.groups.some(g=>groups.data.includes(g.id)));
  }

  /** ACL de leitura: conta configurada por admin não dá acesso irrestrito a qualquer usuário. */
  canUserRead(ctx: AuthContext, a: { unit_id: number; allowed_user_ids: number[]; allowed_group_ids: number[]; kind?:string; config?:Record<string,unknown> }): boolean {
    if (a.unit_id !== ctx.activeUnitId || !ctx.allowedUnitIds.includes(ctx.activeUnitId)) return false;
    if(a.kind==='email_graph' && a.config?.graph_auth==='app_only' && a.config.graph_sync===true && a.config.graph_read_unit_users===true && this.unitReadEligible(ctx))return true;
    return a.allowed_user_ids.includes(ctx.systemUserId) || ctx.groups.some((g) => a.allowed_group_ids.includes(g.id));
  }
}
