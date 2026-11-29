import type { EnvBindings } from "@/types/provider";
import { normalizeProviderId } from "@/config/providerAliases";
import { OAUTH_PROVIDER_META, getValidProviderAccessToken } from "./config";
import { startPkceOrCallbackOAuth, exchangePkceOrCallbackOAuth } from "./pkceFlows";
import { startDeviceCodeOAuth, pollDeviceCodeOAuth } from "./deviceFlows";

export { OAUTH_PROVIDER_META, getValidProviderAccessToken };

export async function startProviderOAuth(
  env: EnvBindings,
  providerId: string,
  options?: { region?: string; startUrl?: string; authMethod?: string }
) {
  const id = normalizeProviderId(providerId);
  const meta = OAUTH_PROVIDER_META[id];
  if (!meta) throw new Error(`OAuth is not supported for provider: ${id}`);
  if (meta.flowType === "device_code") {
    return startDeviceCodeOAuth(env, id, options);
  }
  return startPkceOrCallbackOAuth(env, id);
}

export async function exchangeProviderOAuth(
  env: EnvBindings,
  providerId: string,
  input: string,
  state?: string
) {
  const id = normalizeProviderId(providerId);
  return exchangePkceOrCallbackOAuth(env, id, input, state);
}

export async function pollProviderOAuth(
  env: EnvBindings,
  providerId: string,
  deviceCode: string
) {
  const id = normalizeProviderId(providerId);
  return pollDeviceCodeOAuth(env, id, deviceCode);
}
