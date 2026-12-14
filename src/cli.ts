#!/usr/bin/env node
// The bitbreak CLI: a command for everything a member does, on the daemon of --data-dir, through the
// Daemon Client. `bitbreak daemon` runs the daemon, `bitbreak mcp` the MCP server, and `bitbreak key`
// works without a daemon. Commands print readable text, or JSON with --json, and exit with 0 when
// done, 1 on an error, 2 when the outcome isn't known yet, and 3 when it won't be done (6.5).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  BitbreakError,
  createNode,
  silentLogger,
  type ColonyView,
  type DocumentView,
  type EntryView,
  type NamedFilter,
  type TaskQuery,
  type TaskStateName,
  type TaskView,
  type Verdict,
  type VersionView,
} from '@bitbreak/sdk';
import { MAX_WAIT_MS } from './api.js';
import { DaemonClient, DaemonClientError, resolveDataDir, type Claimed, type NeedsPage } from './client.js';
import { configFromEnv, loadConfigFile, mergeConfig } from './config.js';
import { startDaemon } from './daemon.js';
import { DaemonError } from './errors.js';
import { lockDataDir } from './lock.js';

const HELP = `bitbreak <command> [options]

The member and its daemon
  key                                  Print the member key. Works without a daemon, and makes the key
                                       when the data dir has none.
  daemon [--config file]               Run the daemon. BITBREAK_* variables override the config module.
  mcp                                  Run the MCP server (needs @bitbreak/mcp installed).

The colony
  found <name> --details <file> [--private] [--password]
                                       Found a colony and write its details to <file>, readable only by
                                       you. --password prompts for a password that encrypts the colony.
  open <details file>                  Open a colony from a details file.
  invite <key> --details <file>        Invite a key, and write the details to pass on to <file>.
  join [--name <name>]                 Join with this key's invitation.
  leave                                Stop being a member.
  colony                               The colony's state, members and roles.

Documents
  docs [kind]                          Documents and their versions.
  doc <version>                        One version's text and decisions.
  propose <kind> <file|-> [--replaces <version>] [--reason done|dissolved]
                                       Propose a version. A closure names its reason.
  sign <version>                       Sign a version.
  decline <version> --reason <text>    Decline a version.

Tasks and plans (a task is its id, or <poster key>/<label>)
  post <file|->                        Post a task, as JSON.
  plan <file|->                        Post a plan, as JSON: { "name", "tasks" }.
  plan add <name> <file|->             Add a task to one of your plans.
  plan close <name>                    Close one of your plans.
  tasks [--state <state>] [--poster <key>] [--worker-type <type>] [--to <key or role:name>] [--plan <name>]
                                       List tasks.
  task <task>                          A task with its claims, deliveries and verdicts.
  claim <task>                         Claim a task. The daemon holds the claim for you until you
                                       deliver, fail or release it, or the hold limit passes.
  deliver <task> (--text <text> | --file <file> [--content-type <type>])
                                       Deliver on your held claim.
  fail <task> --reason <text>          Give up your held claim, which uses the attempt.
  release <task>                       Give your held claim back, without using the attempt.
  judge <task> (--accept | --send-back | --reject) [--note <text>]
                                       Judge the task's current delivery.
  withdraw <task> [--reason <text>]    Withdraw a task you posted.

Reading and waiting
  needs                                What needs you: tasks, verdicts, signatures, your invitation.
  wait <task> [--timeout <s>]          Wait until the task is accepted, rejected, withdrawn or stuck,
                                       for up to 600 s by default.
  results <task> [--out <file>] [--delivery <id>]
                                       The accepted result, or with --delivery that delivery's result.
  follow [--filter <name>]             Follow the colony's entries, as they arrive. Filters: laws, work,
                                       addressed-to-me, verdicts-i-owe.

Records and blocks
  record <kind> <file|->               Write a record of a colony kind, rec:<namespace>/<name>, with
                                       JSON content.
  block put <file>                     Store a file as a block, and print its CID.
  block get <cid> [--out <file>]       Fetch a block, to a file or to stdout.

Every command takes
  --data-dir <dir>  The daemon's data dir. Defaults to BITBREAK_DATA_DIR, then ./bitbreak-data.
  --json            Print JSON instead of text. Errors go to stderr as { "error": { code, rule, message } }.

Exit codes
  0  Done. For wait and results: the task is accepted.
  1  An error.
  2  Not known yet: wait timed out, or results has no accepted result yet.
  3  It won't be done: the task was rejected or withdrawn, or is stuck.
`;

/** The exit codes (6.5). */
export const EXIT = { done: 0, error: 1, notYet: 2, wontBeDone: 3 } as const;

/** How long `bitbreak wait` waits when it isn't told. */
const DEFAULT_WAIT_S = 600;

const OPTIONS = {
  'data-dir': { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  config: { type: 'string' },
  details: { type: 'string' },
  private: { type: 'boolean' },
  password: { type: 'boolean' },
  name: { type: 'string' },
  replaces: { type: 'string' },
  reason: { type: 'string' },
  text: { type: 'string' },
  file: { type: 'string' },
  'content-type': { type: 'string' },
  accept: { type: 'boolean' },
  'send-back': { type: 'boolean' },
  reject: { type: 'boolean' },
  note: { type: 'string' },
  timeout: { type: 'string' },
  out: { type: 'string' },
  delivery: { type: 'string' },
  filter: { type: 'string' },
  state: { type: 'string', multiple: true },
  poster: { type: 'string' },
  'worker-type': { type: 'string' },
  to: { type: 'string' },
  plan: { type: 'string' },
} as const;

/** A command that can't run as given, or a refusal of the CLI's own. */
class CliError extends Error {
  constructor(
    message: string,
    readonly code: string = 'bad_request',
    readonly rule: string | null = null,
  ) {
    super(message);
    this.name = 'CliError';
  }
}

function parse(args: string[]) {
  try {
    return parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err: any) {
    // Node's message for an unknown option goes on to explain `--`, which bitbreak never needs.
    const message = err.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? err.message.split('. ')[0] : err.message;
    throw new CliError(`${message.replace(/\.?\s*$/, '.')} Run bitbreak --help`);
  }
}

type Values = ReturnType<typeof parse>['values'];

interface Ctx {
  /** The arguments after the command. */
  args: string[];
  o: Values;
  json: boolean;
  /** The data dir, as an absolute path. */
  dataDir: string;
  client: DaemonClient;
}

type Command = (c: Ctx) => Promise<number>;

/**
 * Run a command. Resolves with the exit code, or null for a command that keeps running: the
 * daemon and the MCP server.
 */
export async function main(argv = process.argv.slice(2)): Promise<number | null> {
  const [cmd, ...rest] = argv;
  let json = rest.includes('--json');
  try {
    if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
      console.log(HELP);
      return EXIT.done;
    }
    if (cmd === 'mcp') return await runMcp(rest);
    const { values, positionals } = parse(rest);
    json = values.json ?? false;
    if (values.help) {
      console.log(HELP);
      return EXIT.done;
    }
    if (cmd === 'daemon') return await runDaemon(values);
    const run = COMMANDS.get(cmd);
    if (!run) throw new CliError(`unknown command "${cmd}". Run bitbreak --help`);
    const dataDir = resolveDataDir(values['data-dir']);
    return await run({ args: positionals, o: values, json, dataDir, client: new DaemonClient({ dataDir }) });
  } catch (err) {
    report(err, json);
    return EXIT.error;
  }
}

// ---- output ---------------------------------------------------------------------------------------

/** Print a command's answer: as JSON with --json, else as text. */
function show(c: Ctx, value: unknown, text: () => string | string[]) {
  if (c.json) console.log(JSON.stringify(value, null, 2));
  else {
    const t = text();
    console.log(typeof t === 'string' ? t : t.join('\n'));
  }
}

/** Print an error to stderr: a line of text, or with --json an error answer like the control API's. */
function report(err: unknown, json: boolean) {
  const coded =
    err instanceof DaemonClientError ||
    err instanceof CliError ||
    err instanceof BitbreakError ||
    err instanceof DaemonError;
  const e = err as { code?: unknown; rule?: unknown };
  const code = coded ? String(e.code) : 'internal';
  const rule = coded && typeof e.rule === 'string' ? e.rule : null;
  const message = err instanceof Error ? err.message : String(err);
  if (json) console.error(JSON.stringify({ error: { code, rule, message } }));
  else {
    const usage = err instanceof CliError && code === 'bad_request';
    console.error(`error: ${message}${coded && !usage ? ` (${code}${rule ? `, rule ${rule}` : ''})` : ''}`);
  }
}

const at = (ms: number) => new Date(ms).toISOString();
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const indent = (text: string) =>
  text
    .split('\n')
    .map((l) => `  ${l}`)
    .join('\n');
const hasData = (t: TaskView) => t.data !== undefined && t.data !== null;

function taskLine(t: TaskView): string {
  const state = `${t.state}${t.stuck ? ' (stuck)' : ''}`;
  return `${state.padEnd(9)}  "${t.label}"  ${t.workerType ?? (t.to ? `for ${t.to}` : 'generic')}  ${t.id}`;
}

function taskText(t: TaskView): string[] {
  const lines = [
    `task "${t.label}" ${t.id}: ${t.state}${t.stuck ? ', stuck' : ''}`,
    `posted by ${t.poster}${t.plan ? `, in plan ${t.plan}` : ''}`,
    `worker type: ${t.workerType ?? (t.to ? 'none' : 'generic')}${t.to ? `; for ${t.to}` : ''}`,
    `judged by ${t.judge ?? 'its poster'}; ${t.attemptsUsed} of ${plural(t.attempts, 'attempt')} used`,
  ];
  if (t.inputs.length) lines.push(`inputs: ${t.inputs.join(', ')}`);
  if (t.replaces) lines.push(`replaces ${t.replaces}`);
  if (t.replacedBy) lines.push(`replaced by ${t.replacedBy}`);
  if (t.lastReason) lines.push(`last reason: ${t.lastReason}`);
  lines.push('instructions:', indent(t.instructions));
  if (hasData(t)) lines.push(`data: ${JSON.stringify(t.data)}`);
  for (const cl of t.claims)
    lines.push(`claim ${cl.id} by ${cl.by}: ${cl.ended ?? (cl.live ? `live until ${at(cl.leaseEnd)}` : 'lapsed')}`);
  for (const d of t.deliveries) {
    const verdict = d.verdict
      ? `${d.verdict.verdict}${d.verdict.note ? `: ${d.verdict.note}` : ''}`
      : 'waiting for a verdict';
    lines.push(
      `delivery ${d.id} by ${d.by}: ${d.bytes} bytes of ${d.contentType}, ${verdict}${d.id === t.current ? ' (current)' : ''}`,
    );
  }
  return lines;
}

function claimText(a: Claimed): string[] {
  const t = a.task;
  const lines = [
    `claimed task "${t.label}" ${t.id}: claim ${a.claim}, attempt ${t.attemptsUsed} of ${t.attempts}`,
    `the daemon holds the claim until ${at(a.held.renewsUntil)}, unless you deliver, fail or release it first`,
  ];
  if (t.lastReason) lines.push(`last reason: ${t.lastReason}`);
  lines.push('instructions:', indent(t.instructions));
  if (hasData(t)) lines.push(`data: ${JSON.stringify(t.data)}`);
  for (const r of Object.values(a.inputs))
    lines.push(
      `input "${r.label}" ${r.task}: ${r.bytes} bytes of ${r.contentType}; read it with bitbreak results ${r.task}`,
    );
  return lines;
}

function colonyText(v: ColonyView): string[] {
  const lines = [
    `colony "${v.name}": ${v.state ?? 'unknown'}`,
    `address: ${v.address}`,
    `founder: ${v.founder}`,
    `network: ${v.private ? 'private' : 'public'}${v.encrypted ? ', encrypted with a password' : ''}`,
    `charter: ${v.charter ? `${v.charter.id} in force` : 'none in force'}`,
    `members:`,
    ...v.members.map((m) => `  ${m.key}${m.name ? ` ${m.name}` : ''}${m.founding ? ' (founding member)' : ''}`),
  ];
  const roles = Object.entries(v.roles);
  if (roles.length) lines.push('roles:', ...roles.map(([role, keys]) => `  ${role}: ${keys.join(', ') || 'nobody'}`));
  const open = v.invitations.filter((i) => i.used === null);
  if (open.length)
    lines.push(
      'invitations not used yet:',
      ...open.map((i) => `  ${i.key}, as ${i.as === 'founding' ? 'a founding member' : 'a member'}: ${i.hash}`),
    );
  if (v.closure) lines.push(`closure in force: ${v.closure.version}${v.closure.reason ? `, ${v.closure.reason}` : ''}`);
  return lines;
}

const signatures = (v: VersionView) =>
  v.signers ? `${v.signs.length} of ${v.signers.need} signatures` : plural(v.signs.length, 'signature');

function docsText(documents: DocumentView[]): string[] {
  if (!documents.length) return ['no documents'];
  return documents.flatMap((d) => [
    `${d.kind}: ${d.inForce ? `${d.inForce} in force` : 'no version in force'}`,
    ...d.versions.map((v) => `  ${v.id}  ${v.state}, proposed by ${v.by}, ${signatures(v)}`),
  ]);
}

function versionText(v: VersionView): string[] {
  const lines = [
    `${v.doc} version ${v.id}: ${v.state}`,
    `proposed by ${v.by}${v.replaces ? `, replacing ${v.replaces}` : ''}`,
  ];
  if (v.reason) lines.push(`closure reason: ${v.reason}`);
  if (v.signs.length) lines.push(`signed by ${v.signs.join(', ')}`);
  for (const d of v.declines) lines.push(`declined by ${d.key}: ${d.reason}`);
  if (v.signers)
    lines.push(
      `needs ${v.signers.need} of ${v.signers.keys.join(', ')}; undecided: ${v.signers.undecided.join(', ') || 'nobody'}`,
    );
  lines.push('', v.text);
  return lines;
}

function needsText(v: NeedsPage): string[] {
  const lines: string[] = [];
  if (v.invitation)
    lines.push(
      `your invitation ${v.invitation.hash}, from ${v.invitation.by}, as ${v.invitation.as === 'founding' ? 'a founding member' : 'a member'}: join with bitbreak join`,
    );
  if (v.tasks.length) lines.push('tasks for you:', ...v.tasks.map((t) => `  ${taskLine(t)}`));
  if (v.verdicts.length)
    lines.push(
      'verdicts you owe:',
      ...v.verdicts.map((x) => `  "${x.task.label}" ${x.task.id}: delivery ${x.delivery.id} by ${x.delivery.by}`),
    );
  if (v.signatures.length)
    lines.push('versions to sign:', ...v.signatures.map((s) => `  ${s.doc} ${s.id}, proposed by ${s.by}`));
  return lines.length ? lines : ['nothing needs you'];
}

const entryLine = (e: EntryView) => `${at(e.ts)}  ${e.kind}  ${e.hash}  by ${e.signer}`;

/** The exit code a task's state gives wait and results. */
function outcome(t: TaskView): number {
  if (t.state === 'accepted') return EXIT.done;
  return t.settled || t.stuck ? EXIT.wontBeDone : EXIT.notYet;
}

// ---- input --------------------------------------------------------------------------------------

/** The command's argument `i`, or a usage error that names it. */
function arg(c: Ctx, i: number, what: string): string {
  const v = c.args[i];
  if (v === undefined || v === '') throw new CliError(`give ${what}. Run bitbreak --help`);
  return v;
}

/** An option the command needs. */
function need<T>(v: T | undefined, what: string): T {
  if (v === undefined || v === '') throw new CliError(`give ${what}. Run bitbreak --help`);
  return v;
}

async function readStdin(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function readBytes(file: string): Uint8Array {
  try {
    return fs.readFileSync(path.resolve(file));
  } catch (err: any) {
    throw new CliError(`can't read ${file}: ${err.message}`);
  }
}

/** Text from a file, or from stdin for `-`. */
async function readText(file: string): Promise<string> {
  return file === '-' ? (await readStdin()).toString('utf8') : Buffer.from(readBytes(file)).toString('utf8');
}

/** JSON from a file, or from stdin for `-`. */
async function readJson(file: string): Promise<any> {
  const text = await readText(file);
  try {
    return JSON.parse(text);
  } catch (err: any) {
    throw new CliError(`${file === '-' ? 'stdin' : file} isn't JSON: ${err.message}`);
  }
}

function writeOut(file: string, data: Uint8Array | string): string {
  const abs = path.resolve(file);
  try {
    fs.writeFileSync(abs, data);
  } catch (err: any) {
    throw new CliError(`can't write ${file}: ${err.message}`);
  }
  return abs;
}

const CONTENT_TYPES: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
};

/** A file's content type, from its extension. */
const contentTypeOf = (file: string) => CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';

/** A password: typed without echo at a terminal, or the first line of stdin otherwise. */
async function readPassword(prompt: string): Promise<string> {
  const stdin = process.stdin;
  let password: string;
  if (!stdin.isTTY) password = (await readStdin()).toString('utf8').split(/\r?\n/)[0];
  else {
    process.stderr.write(prompt);
    password = await new Promise<string>((resolve, reject) => {
      let typed: string[] = [];
      const finish = (err?: Error) => {
        stdin.off('data', onData);
        stdin.setRawMode(false);
        stdin.pause();
        process.stderr.write('\n');
        if (err) reject(err);
        else resolve(typed.join(''));
      };
      const onData = (chunk: string) => {
        for (const ch of chunk) {
          if (ch === '\r' || ch === '\n') return finish();
          if (ch === '\u0003') return finish(new CliError('cancelled'));
          if (ch === '\u007f' || ch === '\b') typed = typed.slice(0, -1);
          else if (ch >= ' ') typed.push(ch);
        }
      };
      stdin.setRawMode(true);
      stdin.setEncoding('utf8');
      stdin.on('data', onData);
      stdin.resume();
    });
  }
  if (!password) throw new CliError('the password is empty');
  return password;
}

// ---- the member and its daemon -----------------------------------------------------------------

async function runDaemon(o: Values): Promise<null> {
  const file = o.config ? await loadConfigFile(o.config) : undefined;
  const env = configFromEnv();
  if (o['data-dir']) env.node = { ...env.node, dataDir: o['data-dir'] };
  const d = await startDaemon(mergeConfig(file, env));
  const shutdown = (sig: string) => {
    console.log(`\n🛑 ${sig} received, stopping...`);
    d.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return null;
}

async function runMcp(args: string[]): Promise<null> {
  const spec = '@bitbreak/mcp';
  let mod: any;
  try {
    mod = await import(spec);
  } catch {
    throw new CliError('the MCP server is in a separate package: npm install @bitbreak/mcp');
  }
  // The server runs on stdio until the agent host closes it, and exits by itself.
  await mod.main(args);
  return null;
}

/** The member key: from the daemon, or, when none runs on the data dir, from the data dir itself (6.3). */
async function key(c: Ctx) {
  let k: string;
  try {
    k = (await c.client.key()).key;
  } catch (err) {
    if (!(err instanceof DaemonClientError && err.code === 'no_daemon')) throw err;
    k = await keyWithoutDaemon(c.dataDir);
  }
  show(c, { key: k }, () => k);
  return EXIT.done;
}

/**
 * Start a node on the data dir just long enough to read its key, which a node makes on its first
 * start, holding the data dir's lock as a daemon does. A node without a colony starts no networking.
 */
async function keyWithoutDaemon(dataDir: string): Promise<string> {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const unlock = lockDataDir(dataDir);
  try {
    const node = await createNode({
      dataDir,
      network: { mdns: false, tcpPort: 0, wsPort: 0, listenHost: '127.0.0.1', rendezvousMs: 0 },
      logger: silentLogger,
    });
    await node.stop();
    return node.key;
  } finally {
    unlock();
  }
}

// ---- the colony ---------------------------------------------------------------------------------

async function found(c: Ctx) {
  const name = arg(c, 0, 'the colony name');
  const detailsFile = need(c.o.details, '--details <file>, the file for the colony details');
  const password = c.o.password ? await readPassword('Password for the colony: ') : undefined;
  const a = await c.client.found({ name, private: c.o.private, password, detailsFile });
  show(c, a, () => [
    `founded colony "${a.colony.name}" (${a.colony.state}) at ${a.colony.address}`,
    `its details are in ${a.detailsFile}, readable only by you`,
  ]);
  return EXIT.done;
}

async function open(c: Ctx) {
  const detailsFile = arg(c, 0, 'the details file');
  const a = await c.client.open({ detailsFile });
  show(
    c,
    a,
    () => `opened colony "${a.colony.name}" (${a.colony.state}), with ${plural(a.colony.members.length, 'member')}`,
  );
  return EXIT.done;
}

async function invite(c: Ctx) {
  const k = arg(c, 0, 'the key to invite');
  const detailsFile = need(c.o.details, '--details <file>, the file for the details to pass on');
  const a = await c.client.invite(k, { detailsFile });
  show(c, a, () => [
    `invited ${k}: invitation ${a.invitation}`,
    `the details are in ${a.detailsFile}, readable only by you: pass the file to the key's operator, who opens the colony with bitbreak open <file>`,
  ]);
  return EXIT.done;
}

async function join(c: Ctx) {
  const a = await c.client.join({ name: c.o.name });
  show(c, a, () => `joined: entry ${a.entry}`);
  return EXIT.done;
}

async function leave(c: Ctx) {
  const a = await c.client.leave();
  show(c, a, () => `left: entry ${a.entry}`);
  return EXIT.done;
}

async function colony(c: Ctx) {
  const v = await c.client.colony();
  show(c, v, () => colonyText(v));
  return EXIT.done;
}

// ---- documents ----------------------------------------------------------------------------------

async function docs(c: Ctx) {
  const a = await c.client.documents(c.args[0]);
  show(c, a, () => docsText(a.documents));
  return EXIT.done;
}

async function doc(c: Ctx) {
  const v = await c.client.document(arg(c, 0, 'the version'));
  show(c, v, () => versionText(v));
  return EXIT.done;
}

async function propose(c: Ctx) {
  const kind = arg(c, 0, 'the document kind, such as charter');
  const text = await readText(arg(c, 1, 'the file with the text, or - for stdin'));
  const reason = c.o.reason;
  if (reason !== undefined && reason !== 'done' && reason !== 'dissolved')
    throw new CliError('--reason is done or dissolved, for a closure');
  const a = await c.client.propose({ kind, text, replaces: c.o.replaces, reason });
  show(c, a, () => `proposed ${kind} version ${a.version}`);
  return EXIT.done;
}

async function sign(c: Ctx) {
  const version = arg(c, 0, 'the version');
  const a = await c.client.sign(version);
  show(c, a, () => `signed ${version}: entry ${a.entry}`);
  return EXIT.done;
}

async function decline(c: Ctx) {
  const version = arg(c, 0, 'the version');
  const a = await c.client.decline(version, need(c.o.reason, '--reason <text>'));
  show(c, a, () => `declined ${version}: entry ${a.entry}`);
  return EXIT.done;
}

// ---- tasks and plans ----------------------------------------------------------------------------

async function post(c: Ctx) {
  const spec = await readJson(arg(c, 0, 'the task file, as JSON, or - for stdin'));
  const a = await c.client.post(spec);
  show(c, a, () => `posted task "${spec.label}": ${a.task}`);
  return EXIT.done;
}

async function plan(c: Ctx) {
  const sub = c.args[0];
  if (sub === 'add') {
    const name = arg(c, 1, 'the plan name');
    const spec = await readJson(arg(c, 2, 'the task file, as JSON, or - for stdin'));
    const a = await c.client.addToPlan(name, spec);
    show(c, a, () => `added task "${spec.label}" to plan ${name}: ${a.task}`);
  } else if (sub === 'close') {
    const name = arg(c, 1, 'the plan name');
    const a = await c.client.closePlan(name);
    show(c, a, () => `closed plan ${name}: entry ${a.entry}`);
  } else {
    const a = await c.client.postPlan(await readJson(arg(c, 0, 'the plan file, as JSON, or - for stdin')));
    show(c, a, () => [
      `posted plan ${a.plan}:`,
      ...Object.entries(a.tasks).map(([label, id]) => `  "${label}"  ${id}`),
    ]);
  }
  return EXIT.done;
}

async function tasks(c: Ctx) {
  const q: TaskQuery = {};
  const states = (c.o.state ?? [])
    .flatMap((s) => s.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
  if (states.length) q.state = states as TaskStateName[];
  if (c.o.poster) q.poster = c.o.poster;
  if (c.o['worker-type']) q.workerType = c.o['worker-type'];
  if (c.o.to) q.to = c.o.to;
  if (c.o.plan) q.plan = c.o.plan;
  const a = await c.client.tasks(q);
  show(c, a, () => (a.tasks.length ? a.tasks.map(taskLine) : 'no tasks'));
  return EXIT.done;
}

async function task(c: Ctx) {
  const t = await c.client.task(arg(c, 0, 'the task'));
  show(c, t, () => taskText(t));
  return EXIT.done;
}

/** Claim a task; the daemon holds every claim made through its API, also between commands (6.7). */
async function claim(c: Ctx) {
  const a = await c.client.claim(arg(c, 0, 'the task'));
  show(c, a, () => claimText(a));
  return EXIT.done;
}

/** The claim the daemon holds on a task for this member, which a person claimed with an earlier command. */
async function heldClaim(c: Ctx, ref: string): Promise<string> {
  const t = await c.client.task(ref);
  const { claims } = await c.client.claims();
  const held = claims.filter((h) => h.task === t.id).sort((x, y) => y.since - x.since)[0];
  if (!held)
    throw new CliError(
      `the daemon holds no claim on task "${t.label}": claim it with bitbreak claim ${ref}. A claim stops being held once it is delivered, failed or released, at the hold limit, or when the daemon restarts`,
      'not_found',
      'no-held-claim',
    );
  return held.claim;
}

async function deliver(c: Ctx) {
  const ref = arg(c, 0, 'the task');
  const { text, file } = c.o;
  if ((text === undefined) === (file === undefined)) throw new CliError('give --text <text> or --file <file>');
  const output =
    file === undefined
      ? { text: text! }
      : { data: readBytes(file), contentType: c.o['content-type'] ?? contentTypeOf(file) };
  const claimId = await heldClaim(c, ref);
  const a = await c.client.deliver(claimId, output);
  show(c, { claim: claimId, ...a }, () => `delivered on claim ${claimId}: delivery ${a.delivery}`);
  return EXIT.done;
}

async function fail(c: Ctx) {
  const ref = arg(c, 0, 'the task');
  const reason = need(c.o.reason, '--reason <text>');
  const claimId = await heldClaim(c, ref);
  const a = await c.client.fail(claimId, reason);
  show(c, { claim: claimId, ...a }, () => `failed claim ${claimId}: entry ${a.entry}`);
  return EXIT.done;
}

async function release(c: Ctx) {
  const claimId = await heldClaim(c, arg(c, 0, 'the task'));
  const a = await c.client.release(claimId);
  show(c, { claim: claimId, ...a }, () => `released claim ${claimId}: entry ${a.entry}`);
  return EXIT.done;
}

const JUDGED: Record<Verdict, string> = { accept: 'accepted', 'send-back': 'sent back', reject: 'rejected' };

async function judge(c: Ctx) {
  const ref = arg(c, 0, 'the task');
  const verdicts = (['accept', 'send-back', 'reject'] as const).filter((v) => c.o[v]);
  if (verdicts.length !== 1) throw new CliError('give one of --accept, --send-back or --reject');
  const verdict = verdicts[0];
  const t = await c.client.task(ref);
  const delivery = t.current;
  if (!delivery) throw new CliError(`task "${t.label}" has no delivery to judge`, 'wrong_state', 'no-delivery');
  const a = await c.client.judge(delivery, { verdict, note: c.o.note });
  show(c, { delivery, ...a }, () => `${JUDGED[verdict]} delivery ${delivery}: entry ${a.entry}`);
  return EXIT.done;
}

async function withdraw(c: Ctx) {
  const ref = arg(c, 0, 'the task');
  const a = await c.client.withdraw(ref, c.o.reason);
  show(c, a, () => `withdrew task ${ref}: entry ${a.entry}`);
  return EXIT.done;
}

// ---- reading and waiting ------------------------------------------------------------------------

async function needs(c: Ctx) {
  const v = await c.client.needs();
  show(c, v, () => needsText(v));
  return EXIT.done;
}

/** Wait for a task to settle or be stuck, in long polls of up to two minutes, until the timeout. */
async function wait(c: Ctx) {
  const ref = arg(c, 0, 'the task');
  const seconds = c.o.timeout === undefined ? DEFAULT_WAIT_S : Number(c.o.timeout);
  if (!Number.isFinite(seconds) || seconds < 0) throw new CliError('--timeout is a number of seconds');
  const deadline = Date.now() + seconds * 1000;
  let t = await c.client.task(ref);
  while (!t.settled && !t.stuck && Date.now() < deadline) {
    const left = Math.max(0, Math.ceil(deadline - Date.now()));
    t = await c.client.wait(t.id, { from: t.state, timeoutMs: Math.min(MAX_WAIT_MS, left) });
  }
  show(c, t, () => {
    const why = t.state === 'failed' && t.lastReason ? ` (${t.lastReason})` : '';
    return `task "${t.label}" ${t.id}: ${t.state}${t.stuck ? ', stuck' : ''}${why}`;
  });
  return outcome(t);
}

async function results(c: Ctx) {
  const ref = arg(c, 0, 'the task');
  const { delivery, out } = c.o;
  let r: Awaited<ReturnType<DaemonClient['result']>>;
  try {
    r = await c.client.result(ref, { delivery });
  } catch (err) {
    // Without an accepted result, tell "not yet" apart from "never", so that a script knows whether to try again.
    if (delivery !== undefined || !(err instanceof DaemonClientError) || err.code !== 'wrong_state') throw err;
    const t = await c.client.task(ref);
    const code = outcome(t);
    if (code === EXIT.done) throw err;
    const why = code === EXIT.notYet ? 'it has no accepted result yet' : "it won't have an accepted result";
    report(
      new CliError(`task "${t.label}" is ${t.state}${t.stuck ? ', stuck' : ''}: ${why}`, err.code, err.rule),
      c.json,
    );
    return code;
  }
  if ('data' in r) {
    const raw = r;
    const about = {
      task: raw.task,
      delivery: raw.delivery,
      result: raw.result,
      contentType: raw.contentType,
      bytes: raw.data.length,
      text: null,
    };
    if (out) {
      const file = writeOut(out, raw.data);
      show(c, { ...about, out: file }, () => `wrote ${raw.data.length} bytes of ${raw.contentType} to ${file}`);
    } else show(c, about, () => `${raw.data.length} bytes of ${raw.contentType}: save them with --out <file>`);
    return EXIT.done;
  }
  const text = r.text ?? '';
  if (out) {
    const file = writeOut(out, text);
    const { text: _text, ...about } = r;
    show(c, { ...about, out: file }, () => `wrote ${about.bytes} bytes of ${about.contentType} to ${file}`);
  } else if (c.json) show(c, r, () => text);
  else process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
  return EXIT.done;
}

/** Follow the colony's entries from the genesis, and then as they arrive, until stopped. */
async function follow(c: Ctx): Promise<number> {
  const filter = c.o.filter as NamedFilter | undefined;
  let cursor: string | undefined;
  for (;;) {
    const page = await c.client.entries({ cursor, filter, wait: MAX_WAIT_MS, limit: 1000 });
    for (const e of page.entries) console.log(c.json ? JSON.stringify(e) : entryLine(e));
    if (page.cursor) cursor = page.cursor;
  }
}

// ---- records and blocks -------------------------------------------------------------------------

async function record(c: Ctx) {
  const kind = arg(c, 0, 'the record kind, rec:<namespace>/<name>');
  const content = await readJson(arg(c, 1, 'the file with the content, as JSON, or - for stdin'));
  const a = await c.client.record(kind, content);
  show(c, a, () => `wrote a ${kind} record: entry ${a.entry}`);
  return EXIT.done;
}

async function block(c: Ctx) {
  const sub = c.args[0];
  if (sub === 'put') {
    const a = await c.client.putBlock(readBytes(arg(c, 1, 'the file to store')));
    show(c, a, () => `stored ${a.bytes} bytes: ${a.cid}`);
    return EXIT.done;
  }
  if (sub !== 'get') throw new CliError('use bitbreak block put <file>, or bitbreak block get <cid> [--out <file>]');
  const cid = arg(c, 1, 'the CID');
  const bytes = await c.client.getBlock(cid);
  if (c.o.out) {
    const file = writeOut(c.o.out, bytes);
    show(c, { cid, bytes: bytes.length, out: file }, () => `wrote ${bytes.length} bytes to ${file}`);
  } else if (c.json) show(c, { cid, bytes: bytes.length, base64: Buffer.from(bytes).toString('base64') }, () => '');
  else process.stdout.write(bytes);
  return EXIT.done;
}

const COMMANDS = new Map<string, Command>([
  ['key', key],
  ['found', found],
  ['open', open],
  ['invite', invite],
  ['join', join],
  ['leave', leave],
  ['colony', colony],
  ['docs', docs],
  ['doc', doc],
  ['propose', propose],
  ['sign', sign],
  ['decline', decline],
  ['post', post],
  ['plan', plan],
  ['tasks', tasks],
  ['task', task],
  ['claim', claim],
  ['deliver', deliver],
  ['fail', fail],
  ['release', release],
  ['judge', judge],
  ['withdraw', withdraw],
  ['needs', needs],
  ['wait', wait],
  ['results', results],
  ['follow', follow],
  ['record', record],
  ['block', block],
]);

/** True when this file is the program being run (directly, or through an npm bin link). */
export function isMainModule(metaUrl: string) {
  try {
    return fs.realpathSync(process.argv[1] || '') === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

/** Exit once stdout and stderr have taken everything written to them, so that piped output isn't cut short. */
function exit(code: number) {
  process.exitCode = code;
  process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
}

if (isMainModule(import.meta.url)) {
  main().then((code) => {
    if (code !== null) exit(code);
  });
}
