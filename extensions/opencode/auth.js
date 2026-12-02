import {
  startLoopbackLogin as defaultStartLoopbackLogin,
  refreshNativeCredential as defaultRefreshNativeCredential,
} from '../../native-wire/oauth-loopback.mjs';
import { acceptGoogleMainTerms as defaultAcceptGoogleMainTerms } from '../../src/gateway/terms.mjs';
import { fetchGoogleSubscription as defaultFetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { fetchGoogleUsageInfo as fetchQuotaWindows } from '../../src/gateway/quota-transport.mjs';
import { decodeUsageInfo } from '../../src/gateway/quota.mjs';
import { decodeSubscription as defaultDecodeSubscription } from '../../src/gateway/subscription.mjs';
import { identifyGoogleAccount as defaultIdentifyGoogleAccount } from '../../src/gateway/oauth-identity.mjs';
import { DEFAULT_OAUTH_PROFILE } from '../../src/gateway/oauth-client-defaults.mjs';
import { resolveOAuthConfig } from '../pi/auth.js';
import { PROVIDER_ID, VIRTUAL_BASE_URL } from './models.js';
import { createOpenCodeFetch } from './fetch.js';

function computeExpiresAtMs(expiresInSeconds) {
  const ttlSeconds = Number.isFinite(expiresInSeconds) && expiresInSeconds > 0 ? expiresInSeconds : 3600;
  return Date.now() + Math.max(60, ttlSeconds - 300) * 1000;
}

export function createOpenCodeAuthHook({
  client,
  env = process.env,
  acceptTerms = env?.GEMINI_OPENCODE_ACCEPT_TERMS === '1',
  acceptTermsOnLogin = () => acceptTerms,
  startLoopbackLogin = defaultStartLoopbackLogin,
  refreshNativeCredential = defaultRefreshNativeCredential,
  acceptGoogleMainTerms = defaultAcceptGoogleMainTerms,
  fetchGoogleSubscription,
  fetchGoogleUsageInfo,
  decodeSubscription = defaultDecodeSubscription,
  identifyGoogleAccount = defaultIdentifyGoogleAccount,
  defaultProfile = DEFAULT_OAUTH_PROFILE,
  openTurn,
  uploadImages,
  useContextReferences,
  readQuota = fetchQuotaWindows,
  now = Date.now,
} = {}) {
  const subscriptionFetch = fetchGoogleSubscription || fetchGoogleUsageInfo || defaultFetchGoogleSubscription;
  // Advisory display-only tier for provider.models(); each loader maintains its own isolated { identity, tier }.
  let displayTierState = { identity: null, tier: 'unknown' };

  async function detectSubscriptionTier(accessToken, { signal } = {}) {
    try {
      const { payload } = await subscriptionFetch(accessToken, { signal, timeoutMs: 8000 });
      const sub = decodeSubscription(payload);
      return typeof sub?.tier === 'string' && sub.tier ? sub.tier : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async function detectAccountId(accessToken) {
    try {
      const identity = await identifyGoogleAccount({ accessToken }, { timeoutMs: 8000 });
      return typeof identity?.email === 'string' && identity.email ? identity.email : undefined;
    } catch {
      return undefined;
    }
  }

  async function finalizeLoginTokens(config, tokens, acceptForThisLogin) {
    if (!tokens || typeof tokens.refreshToken !== 'string' || !tokens.refreshToken) {
      return { type: 'failed' };
    }
    const scoped = await refreshNativeCredential(config, tokens.refreshToken);
    if (!scoped?.accessToken) {
      return { type: 'failed' };
    }
    if (acceptForThisLogin) await acceptGoogleMainTerms(scoped.accessToken, { signal: AbortSignal.timeout(20_000) });
    const [tier, accountId] = await Promise.all([
      detectSubscriptionTier(scoped.accessToken),
      detectAccountId(scoped.accessToken),
    ]);
    const refresh = scoped.refreshToken || tokens.refreshToken;
    displayTierState = { identity: refresh, tier };
    return {
      type: 'success',
      refresh,
      access: scoped.accessToken,
      expires: computeExpiresAtMs(scoped.expiresInSeconds ?? tokens.expiresInSeconds),
      ...(accountId ? { accountId } : {}),
    };
  }

  async function beginLoopbackAuthorize({ remote = false } = {}) {
    const config = resolveOAuthConfig({ defaultProfile, env });
    const acceptForThisLogin = acceptTermsOnLogin() === true;
    const termsNotice = acceptForThisLogin
      ? ' This sign-in will submit acceptance of the Gemini main-service terms for the Google account you select: https://policies.google.com/terms . Cancel sign-in if you do not agree.'
      : ' No Gemini terms are accepted by this sign-in.';
    const session = await startLoopbackLogin(config);
    const authUrl = typeof session?.authorizationUrl === 'string' && session.authorizationUrl.trim()
      ? session.authorizationUrl.trim()
      : '';
    if (!authUrl) {
      try { session?.close?.('NO_AUTH_URL'); } catch {}
      throw new Error('OAuth loopback login did not return an authorization URL');
    }

    if (remote) {
      return {
        url: authUrl,
        instructions:
          'Complete Google sign-in in your browser, then paste the full localhost redirect URL below.' + termsNotice,
        method: 'code',
        async callback(pastedUrl) {
          let tokens;
          try {
            if (typeof pastedUrl !== 'string' || !pastedUrl.includes('code=')) {
              return { type: 'failed' };
            }
            await session.completeCallbackUrl(pastedUrl.trim());
            tokens = await session.done;
          } catch {
            return { type: 'failed' };
          } finally {
            try { session.close('LOGIN_CLEANUP'); } catch {}
          }
          return await finalizeLoginTokens(config, tokens, acceptForThisLogin);
        },
      };
    }

    return {
      url: authUrl,
      instructions:
        'Complete Google sign-in in your browser. The localhost callback is automatic.' + termsNotice,
      method: 'auto',
      async callback() {
        let tokens;
        try {
          tokens = await session.done;
        } catch {
          return { type: 'failed' };
        } finally {
          try { session.close('LOGIN_CLEANUP'); } catch {}
        }
        return await finalizeLoginTokens(config, tokens, acceptForThisLogin);
      },
    };
  }

  function accountTokenResolver(getAuth, initial, readAllowance) {
    // Track in-memory credential, tier, and accountEpoch strictly per-loader so concurrent loaders
    // or account switches/logouts never cross-contaminate tiers, reuse stale tokens, or write back old accounts.
    let liveCred = {
      refresh: initial.refresh,
      access: initial.access || '',
      expires: Number.isFinite(initial.expires) ? initial.expires : 0,
    };
    let tierState = { identity: null, tier: 'unknown' };
    let accountEpoch = 0;
    let inflightRefresh = null;
    let inflightRefreshIdentity = null;
    let inflightTierProbe = null;
    let inflightTierProbeIdentity = null;

    const verifyIdentityMatches = async (expectedRefresh) => {
      const current = await getAuth();
      if (!current || current.type !== 'oauth' || typeof current.refresh !== 'string' || !current.refresh) {
        liveCred = null;
        tierState = { identity: null, tier: 'unknown' };
        accountEpoch++;
        throw Object.assign(new Error('Google Gemini OAuth session is signed out. Run /connect to sign in again.'), {
          code: 'OAUTH_LOGGED_OUT',
          status: 401,
        });
      }
      if (current.refresh !== expectedRefresh) {
        throw Object.assign(new Error('Google Gemini OAuth account changed during token refresh; retry request.'), {
          code: 'OAUTH_ACCOUNT_CHANGED',
          status: 401,
        });
      }
      return current;
    };

    const resolveTierForIdentity = async (accessToken, identity, { signal } = {}) => {
      if (tierState.identity === identity) return tierState.tier;
      if (inflightTierProbe && inflightTierProbeIdentity === identity) {
        return inflightTierProbe;
      }
      const probePromise = (async () => {
        const tier = await detectSubscriptionTier(accessToken, { signal });
        await verifyIdentityMatches(identity);
        tierState = { identity, tier };
        displayTierState = { identity, tier };
        return tier;
      })();
      inflightTierProbe = probePromise;
      inflightTierProbeIdentity = identity;
      try {
        return await probePromise;
      } finally {
        if (inflightTierProbe === probePromise) {
          inflightTierProbe = null;
          inflightTierProbeIdentity = null;
        }
      }
    };

    const resolveAccessToken = async ({ signal, forceRefresh = false } = {}) => {
      const latest = await getAuth();
      if (!latest || latest.type !== 'oauth' || typeof latest.refresh !== 'string' || !latest.refresh) {
        liveCred = null;
        tierState = { identity: null, tier: 'unknown' };
        accountEpoch++;
        throw Object.assign(new Error('Google Gemini OAuth session is signed out. Run /connect to sign in again.'), {
          code: 'OAUTH_LOGGED_OUT',
          status: 401,
        });
      }

      // Account switch detected: replace in-memory state immediately and bump accountEpoch.
      if (!liveCred || latest.refresh !== liveCred.refresh) {
        liveCred = {
          refresh: latest.refresh,
          access: latest.access || '',
          expires: Number.isFinite(latest.expires) ? latest.expires : 0,
        };
        tierState = { identity: null, tier: 'unknown' };
        accountEpoch++;
      } else if (latest.access && Number.isFinite(latest.expires) && latest.expires > liveCred.expires) {
        liveCred = {
          refresh: latest.refresh,
          access: latest.access,
          expires: latest.expires,
        };
      }

      const activeEpoch = accountEpoch;
      if (!forceRefresh && liveCred.access && liveCred.expires > now() + 60_000) {
        const currentIdentity = liveCred.refresh;
        const currentAccess = liveCred.access;
        if (readAllowance) {
          const [subscriptionTier, allowance] = await Promise.all([
            resolveTierForIdentity(currentAccess, currentIdentity, { signal }),
            readAllowance(currentAccess),
          ]);
          await verifyIdentityMatches(currentIdentity);
          return { subscriptionTier, allowance };
        }
        const subscriptionTier = await resolveTierForIdentity(currentAccess, currentIdentity, { signal });
        return { accessToken: currentAccess, subscriptionTier, accountEpoch: activeEpoch };
      }

      const startRefreshIdentity = liveCred.refresh;
      if (inflightRefresh && inflightRefreshIdentity === startRefreshIdentity) {
        return inflightRefresh;
      }

      const refreshPromise = (async () => {
        const config = resolveOAuthConfig({ defaultProfile, env });
        const refreshed = await refreshNativeCredential(config, startRefreshIdentity, { signal });
        if (!refreshed?.accessToken) {
          throw Object.assign(new Error('OAuth refresh did not return an access token'), {
            code: 'OAUTH_REFRESH_FAILED',
            status: 401,
          });
        }
        // Probe subscription tier BEFORE mutating live state or writing back, then re-verify
        // auth identity AFTER all network awaits so account switch / logout during tier detection
        // can never overwrite the new account or return a stale token.
        // Persist a rotated OAuth credential even if the independent quota
        // service is down; never write it back after an account switch.
        const allowanceResult = readAllowance && Promise.allSettled([readAllowance(refreshed.accessToken)]);
        const tier = await detectSubscriptionTier(refreshed.accessToken, { signal });
        await verifyIdentityMatches(startRefreshIdentity);
        const nextCred = {
          refresh: refreshed.refreshToken || startRefreshIdentity,
          access: refreshed.accessToken,
          expires: computeExpiresAtMs(refreshed.expiresInSeconds),
        };
        liveCred = nextCred;
        tierState = { identity: nextCred.refresh, tier };
        displayTierState = { identity: nextCred.refresh, tier };
        try {
          await client?.auth?.set?.({
            path: { id: PROVIDER_ID },
            body: {
              type: 'oauth',
              refresh: nextCred.refresh,
              access: nextCred.access,
              expires: nextCred.expires,
            },
          });
        } catch {
          // Non-fatal: keep refreshed access token in memory even if client persistence fails.
        }
        if (allowanceResult) {
          const [outcome] = await allowanceResult;
          if (outcome.status === 'rejected') throw outcome.reason;
          await verifyIdentityMatches(nextCred.refresh);
          return { subscriptionTier: tier, allowance: outcome.value };
        }
        return { accessToken: nextCred.access, subscriptionTier: tier, accountEpoch: activeEpoch };
      })();

      inflightRefresh = refreshPromise;
      inflightRefreshIdentity = startRefreshIdentity;
      try {
        return await refreshPromise;
      } finally {
        if (inflightRefresh === refreshPromise) {
          inflightRefresh = null;
          inflightRefreshIdentity = null;
        }
      }
    };

    return resolveAccessToken;
  }

  async function loader(getAuth) {
    const initial = await getAuth();
    if (!initial || initial.type !== 'oauth' || !initial.refresh) return {};
    return {
      apiKey: 'gemini-app-oauth',
      baseURL: VIRTUAL_BASE_URL,
      fetch: createOpenCodeFetch({
        useContextReferences,
        resolveAccessToken: accountTokenResolver(getAuth, initial),
        ...(openTurn ? { openTurn } : {}),
        ...(uploadImages ? { uploadImages } : {}),
      }),
    };
  }

  return {
    auth: {
      provider: PROVIDER_ID,
      options:[{key:'terms-on-login',label:'新账号登录时提交 Gemini 主服务条款',default:false,
        description:'仅在你发起 Google 登录并完成授权时提交，不在生成、额度刷新、后台或安装时提交。',
        confirm:'开启后，本机今后每次完成该插件的 Google 登录，会代表所选账号向 Google 提交接受 Gemini 主服务条款。请先阅读 https://policies.google.com/terms 。确定授权？'},
        {key:'context-references',label:'大上下文原文引用',default:false,
        description:'仅本机 Codex → Neon。把系统指令、工具定义和历史正文以文本附件上传同一 Google 账号，对匹配的旧内容只发送引用。Google 文件服务的留存不等于临时聊天；不用于禁止附件上传的项目。',
        confirm:'启用后，符合条件的真实聊天会把系统指令、工具定义和较长的历史正文作为文本附件提交给 Google 文件服务，可能包含代码或工具输出。确定启用？'}],
      loader,
      async usage(getAuth, _provider, { signal } = {}) {
        const initial = await getAuth();
        if (initial?.type !== 'oauth' || !initial.refresh) throw new Error('Gemini App 未登录');
        // Magpie bounds the whole card at 20 s; plan (8 s) and windows (15 s)
        // are independent reads of the same credential, not two serial budgets.
        const readAllowance = token => readQuota(token, { signal, timeoutMs: 15000 });
        const { subscriptionTier, allowance: { payload } } = await accountTokenResolver(getAuth, initial, readAllowance)({ signal });
        const windows = decodeUsageInfo(payload).usageRows.map(({ label, providerPercent, providerTimestamp }) => ({
          name: ({ 'Current usage': '当前用量', 'Weekly limit': '周额度' })[label] || label,
          used: providerPercent,
          resetsAt: providerTimestamp,
        }));
        const plan = ({ pro: 'Google AI Pro', plus: 'Google AI Plus', ultra: 'Google AI Ultra', ultra_neon: 'Google AI Ultra (Neon)', free: 'Gemini Free' })[subscriptionTier];
        return { plan, windows, ...(windows.length ? {} : { error: 'Google 未返回额度窗口' }) };
      },
      methods: [
        {
          type: 'oauth',
          label: 'Google Gemini OAuth (Browser — automatic localhost callback)',
          authorize: () => beginLoopbackAuthorize({ remote: false }),
        },
        {
          type: 'oauth',
          label: 'Google Gemini OAuth (Remote / Headless — paste redirect URL)',
          authorize: () => beginLoopbackAuthorize({ remote: true }),
        },
      ],
    },
    getSubscriptionTier: () => displayTierState.tier,
  };
}
