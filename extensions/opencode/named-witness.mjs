// Optional verifier for explicitly armed local Codex smoke sessions. No prompt,
// transcript, raw label, account identifier, or token is written to the receipt.
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { namedAttribution } from '../../src/gateway/native-evidence.mjs';

const canary = /^d173c7[0-9a-f]{2}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const folder = () => join(homedir(), '.local', 'state', 'magpie-gemini-verify-once');
const privateToUser = st => st.uid === process.getuid() && !(st.mode & 0o077);

export async function armedWitness(headers, model, dir) {
  const session = headers.get('x-magpie-session');
  if (!canary.test(session ?? '') || headers.get('x-magpie-caller-agent') !== 'codex' ||
      headers.has('x-magpie-caller-via') || !['gemini-neon','gemini-carbon'].includes(model)) return null;
  dir ??= folder();
  let arm;
  try {
    const scope = await lstat(dir);
    if (!scope.isDirectory() || !privateToUser(scope)) throw Error('Unsafe local verification directory');
    arm = await open(join(dir, 'armed.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let intent;
  try {
    const st = await arm.stat();
    if (!st.isFile() || !privateToUser(st) || st.nlink !== 1 || st.size > 1024) throw Error('Unsafe local verification intent');
    intent = JSON.parse(await arm.readFile('utf8'));
  } finally { await arm.close(); }
  const now = Date.now();
  if (intent.session !== session || intent.model !== model ||
      !Number.isSafeInteger(intent.expires) || intent.expires <= now || intent.expires - now > 600_000) return null;

  async function append(record) {
    if (Date.now() >= intent.expires) throw Error('Local verification expired; start a new synthetic run');
    const file = await open(join(dir, `${session}.jsonl`),
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0o600);
    try {
      const st = await file.stat();
      if (!st.isFile() || !privateToUser(st) || st.nlink !== 1 || st.size > 4096) throw Error('Unsafe local verification receipt');
      await file.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
    } finally { await file.close(); }
  }

  async function accepted(result) {
    const evidence = result.nativeEvidence;
    const observedMode = result.resolvedModeCategory;
    const attribution = namedAttribution(result.attribution);
    if (result.incomplete || evidence?.phase !== 'validate' || evidence.observedMode !== observedMode ||
        !(evidence.modelCompleted || (evidence.wireEnded && evidence.grpcStatus === 0)) ||
        evidence.fallback === 1 || (evidence.downgradeReason ?? 0) !== 0 ||
        !((model === 'gemini-neon' && observedMode === 3 && attribution === '4 Neon') ||
          (model === 'gemini-carbon' && observedMode === 8 && attribution === '4 Carbon'))) {
      throw Error('Synthetic turn has no conclusive upstream named-model witness');
    }
    await append({model, observedMode, attribution, kind: result.calls.length ? 'calls' : 'text'});
  }
  async function rejected(evidence) {
    await append({model, kind:'rejected', code:'MODEL_DOWNGRADE_REJECTED',
      observedMode:evidence?.observedMode ?? null, attribution:evidence?.modelAttribution ?? null});
  }
  return {accepted, rejected};
}
