import { PROVIDER_ID, mergeOpenCodeConfig, filterOpenCodeModels } from './models.js';
import { createOpenCodeAuthHook } from './auth.js';

export function createGeminiAppOpenCodePlugin(deps = {}) {
  return async function GeminiAppOpenCodePlugin(input = {}, options = {}) {
    const thread = options?.['context-reference-thread'];
    if (thread !== undefined && (typeof thread !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(thread))) {
      throw new TypeError('context-reference-thread must be one exact Codex thread UUID');
    }
    const { auth, getSubscriptionTier } = createOpenCodeAuthHook({
      client: input?.client,
      ...(typeof input.magpie?.option === 'function' ? {acceptTermsOnLogin: () => input.magpie.option(PROVIDER_ID,'terms-on-login') === true} : {}),
      useContextReferences: (session, child) => thread === undefined
        ? input.magpie?.option?.(PROVIDER_ID,'context-references') === true
        : session === thread && (child === null || child === thread),
      ...deps,
    });

    return {
      async config(cfg) {
        mergeOpenCodeConfig(cfg);
      },
      auth,
      provider: {
        id: PROVIDER_ID,
        async models(provider) {
          return filterOpenCodeModels(provider?.models, getSubscriptionTier());
        },
      },
    };
  };
}

export const GeminiAppOpenCodePlugin = createGeminiAppOpenCodePlugin();
export default GeminiAppOpenCodePlugin;
