// Only a fully completed, verified empty ordinary turn is recoverable automatically.
// Never promote thoughts/shareable/structured output to an assistant answer.
import crypto from 'node:crypto';
import { MODEL_MODES, canonicalModel } from '../openai-contract.mjs';
import { parse } from '../../native-wire/protobuf.mjs';
import { protocolError } from '../tool-protocol.mjs';
export const EMPTY_RESPONSE_REASONS = Object.freeze(['no_text', 'whitespace_only', 'thoughts_only', 'post_parse_empty']);
const THOUGHT_UTF8 = new TextDecoder('utf-8', { fatal: true });

function decodeCleanThoughtText(buf, { trim = true } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > 65536) return null;
  let text;
  try {
    text = THOUGHT_UTF8.decode(buf);
  } catch {
    return null;
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return null;
  const trimmed = text.trim();
  if (!trimmed.length) return null;
  return trim ? trimmed : text;
}

export function extractNativeThoughtSummary(fields) {
  const steps = [];
  let postAnswerChip = false;
  if (Array.isArray(fields)) {
    for (const field of fields) {
      if (field.number !== 6 || field.wire !== 2 || field.payload.length === 0) continue;
      let outer;
      try {
        outer = parse(field.payload);
      } catch {
        continue;
      }
      const card = outer.find(f => f.number === 13 && f.wire === 2 && f.payload.length > 0);
      if (!card) continue;
      let sub;
      try {
        sub = parse(card.payload);
      } catch {
        continue;
      }
      // Field 14 = 1 marks the post-answer collapsed UI chip ("Analyzed ...").
      if (sub.some(f => f.number === 14 && f.wire === 0 && f.payload.some(b => b !== 0))) {
        postAnswerChip = true;
        continue;
      }
      let body = decodeCleanThoughtText(sub.find(f => f.number === 4 && f.wire === 2)?.payload);
      if (!body) {
        const f6 = sub.find(f => f.number === 6 && f.wire === 2 && f.payload.length > 0);
        if (f6) {
          try {
            body = decodeCleanThoughtText(parse(f6.payload).find(f => f.number === 1 && f.wire === 2)?.payload);
          } catch {}
        }
      }
      if (body) {
        steps.push(`${body}\n\n`);
        continue;
      }
      const title = decodeCleanThoughtText(sub.find(f => f.number === 9 && f.wire === 2)?.payload);
      const subtitle = decodeCleanThoughtText(sub.find(f => f.number === 10 && f.wire === 2)?.payload);
      let action = null;
      const f3 = sub.find(f => f.number === 3 && f.wire === 2 && f.payload.length > 0);
      if (f3) {
        try {
          action = decodeCleanThoughtText(parse(f3.payload).find(f => f.number === 3 && f.wire === 2)?.payload);
        } catch {}
      }
      const detail = subtitle || action;
      if (title && detail) steps.push(`**${title}**\n${detail}\n\n`);
      else if (title) steps.push(`**${title}**\n\n`);
      else if (detail) steps.push(`${detail}\n\n`);
    }
  }
  let modelThoughtText = null;
  if (steps.length === 0 && Array.isArray(fields)) {
    const model = fields.find(f => f.number === 1 && f.wire === 2);
    if (model) {
      try {
        const mf = parse(model.payload);
        const thoughts = mf.find(f => f.number === 12 && f.wire === 2);
        if (thoughts) {
          const tf = parse(thoughts.payload);
          const t1 = tf.find(f => f.number === 1 && f.wire === 2);
          if (t1) modelThoughtText = decodeCleanThoughtText(t1.payload, { trim: false });
        }
      } catch {}
    }
  }
  return { steps, modelThoughtText, postAnswerChip };
}

export function inspectNativeOutput(fields) {
  const singular = (list, number, wire = 2) => {
    const found = list.filter(field => field.number === number);
    if (found.length > 1 || found.some(field => field.wire !== wire)) throw protocolError('INVALID_NATIVE_RESPONSE', 502);
    return found[0];
  };
  const refusal = [13, 17].some(number => singular(fields, number) !== undefined);
  const model = singular(fields, 1), mf = model ? parse(model.payload) : [];
  const shareable = singular(mf, 7), thoughts = singular(mf, 12);
  const tf = thoughts ? parse(thoughts.payload) : [];
  const thoughtText = singular(tf, 1);
  let thoughtBytes = thoughtText?.payload.length ?? 0;
  for (const field of tf) {
    if (field.number === 3 && field.wire === 2 && field.payload.length > 0) thoughtBytes += field.payload.length;
  }
  // Structured thought headers (ModelResponse field 16) can repeat; sum wire===2 payloads without singular().
  let structuredThoughtHeaderBytes = 0;
  for (const field of mf) {
    if (field.number === 16 && field.wire === 2 && field.payload.length > 0) structuredThoughtHeaderBytes += field.payload.length;
  }
  // ClientGenerateResponse field 6 (live thinking step summary) and repeated field 8
  // (accumulated summaries) carry Gemini 4 Neon thoughts outside ModelResponse.field 12/16.
  // Never use singular() because field 8 repeats and field 6 replaces step-by-step.
  let clientThoughtBytes = 0;
  let clientThoughtHasher = null;
  for (const field of fields) {
    if ((field.number === 6 || field.number === 8) && field.wire === 2 && field.payload.length > 0) {
      clientThoughtBytes += field.payload.length;
      if (!clientThoughtHasher) clientThoughtHasher = crypto.createHash('sha256');
      clientThoughtHasher.update(Buffer.from([field.number]));
      clientThoughtHasher.update(String(field.payload.length));
      clientThoughtHasher.update(':');
      clientThoughtHasher.update(field.payload);
      clientThoughtHasher.update('\0');
    }
  }
  const modelThoughtBytes = thoughtBytes + structuredThoughtHeaderBytes;
  const nativeThoughtBytes = modelThoughtBytes + clientThoughtBytes;
  const thoughtsPresent = thoughtBytes > 0 || clientThoughtBytes > 0;
  const thoughtStepKey = clientThoughtHasher ? clientThoughtHasher.digest('hex') : null;
  // Descriptor model field19 is completenessState. Retain only the bounded raw
  // enum for diagnostics; its values are not established as acceptance rules.
  const completeness = mf.filter(field => field.number === 19);
  const cf = completeness.length === 1 && completeness[0].wire === 0 ? completeness[0] : null;
  const completenessState = cf && cf.payload.length <= 5
    ? cf.payload.reduce((value, byte, i) => value + (byte & 127) * 2 ** (7 * i), 0) : null;
  // Native media/tree/artifact/goal channels are not caller-owned prompt tools.
  const structured = [4, 5, 13, 21, 23, 24, 25].some(number => mf.some(field => field.number === number && field.payload.length > 0));
  return { nativeShareableTextBytes: shareable?.payload.length ?? 0, nativeThoughtsPresent: thoughtsPresent,
    nativeThoughtBytes, modelThoughtBytes, thoughtStepKey,
    nativeStructuredOutputPresent: structured, nativeRefusalPresent: refusal,
    ...(Number.isSafeInteger(completenessState) && completenessState >= 0 && completenessState <= 0x7fffffff ? { nativeCompletenessState: completenessState } : {}) };
}
export function isVerifiedEmptyResponse(error, model, { allowAutoModel = false } = {}) {
  const resolvedModel = canonicalModel(model);
  const e = error?.nativeEvidence;
  const isAuto = allowAutoModel === true && resolvedModel === 'gemini-auto';
  const modeOk = isAuto
    ? (e?.observedMode === null || e?.observedMode === undefined || (Number.isSafeInteger(e.observedMode) && e.observedMode >= 0 && e.observedMode <= 64))
    : (MODEL_MODES[resolvedModel] !== undefined && e?.observedMode === MODEL_MODES[resolvedModel]);
  return error?.status === 502 && error.code === 'EMPTY_NATIVE_RESPONSE' &&
    e?.phase === 'validate' && e.upstreamHttpStatus === 200 && e.grpcStatus === 0 &&
    e.wireEnded === true && e.modelCompleted === true && modeOk &&
    ['no_text', 'whitespace_only', 'thoughts_only'].includes(e.emptyResponseReason) &&
    Number.isSafeInteger(e.nativeTextBytes) && e.nativeTextBytes >= 0 && e.nativeTextBytes <= 8 * 1024 * 1024 &&
    (e.emptyResponseReason === 'whitespace_only' ? e.nativeTextBytes > 0 : e.nativeTextBytes === 0) &&
    typeof e.nativeThoughtsPresent === 'boolean' && (e.emptyResponseReason !== 'thoughts_only' || e.nativeThoughtsPresent === true) &&
    e.nativeShareableTextBytes === 0 && e.nativeStructuredOutputPresent === false && e.nativeRefusalPresent === false &&
    e.http2ResetCode === undefined &&
    (isAuto || ((e.fallback === undefined || e.fallback === 0) && (e.downgradeReason === undefined || e.downgradeReason === 0)));
}

/**
 * Shared terminal-outcome gate for interrupted turns across HTTP Gateway, Pi,
 * OpenClaw, and OpenCode. Unverified output (refusal/downgrade/missing mode)
 * and caller aborts NEVER qualify for partial-success completion.
 */
export function canCompleteInterruptedOutput({
  error,
  publishedBytes = 0,
  callCount = 0,
  hasVisibleText = false,
  prefixBytes = 2048,
  aborted = false,
  allowPrefixPartialOnTransport = false,
  salvageToolErrors = false,
  toolErrors = null,
} = {}) {
  if (aborted || error?.unverifiedOutput === true) return false;
  if (allowPrefixPartialOnTransport) {
    return (
      publishedBytes >= prefixBytes ||
      callCount > 0 ||
      (error?.postOutputIdleStall === true && hasVisibleText)
    );
  }
  const usableTimeout =
    error?.code === 'NATIVE_TURN_TIMEOUT' &&
    (callCount > 0 || (error?.postOutputIdleStall === true && hasVisibleText));
  const salvageValidatedCalls = Boolean(
    salvageToolErrors && callCount > 0 && toolErrors?.has?.(error?.code),
  );
  return usableTimeout || salvageValidatedCalls;
}

// Strip verbatim upstream Gemini grounding/citation boilerplate if the model
// accidentally echoes its internal system instructions into visible display text.
const LEAKED_GROUNDING_PROMPT_RE = /((?:\r?\n)*)[ \t]*(?:방금[ \t]*\r?\n)?system\r?\nDo NOT issue search queries to the google search tool for this prompt unless the user explicitly asks for it\.\r?\n\*\*Citation guidelines\*\*[\s\S]{100,2500}?\*\*Source Requirement:\*\*[\s\S]{100,2500}?\*\*A Citation Example:\*\*[\s\S]{20,600}?Justin Mason[\s\S]{20,400}?tax return filing\."[ \t]*((?:\r?\n)*)/g;

export function stripLeakedGroundingPrompt(text) {
  if (typeof text !== 'string' || !text.includes('Do NOT issue search queries to the google search tool')) {
    return text;
  }
  return text.replace(LEAKED_GROUNDING_PROMPT_RE, (match, lead, trail, offset, source) => {
    if (offset > 0 && !lead.length) return match;
    const hasBefore = offset > 0;
    const hasAfter = offset + match.length < source.length;
    return hasBefore && hasAfter ? '\n\n' : '';
  });
}
