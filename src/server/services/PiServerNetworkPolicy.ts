export type PiServerNetwork = 'SANDBOX' | 'MAINNET';

export interface PiNetworkEnvironment {
  PI_NETWORK?: string;
  PI_SANDBOX_MODE?: string;
  VITE_PI_ENV?: string;
  VITE_PI_SANDBOX?: string;
}

export interface PiServerNetworkConfig {
  network: PiServerNetwork;
  sandbox: boolean;
}

/**
 * Resolve Pi payment network from explicit deployment configuration only.
 * Missing, invalid, or conflicting values fail closed. Host/URL is never
 * accepted as a network authority.
 */
export function resolvePiServerNetworkConfig(
  env: PiNetworkEnvironment
): PiServerNetworkConfig | null {
  const candidates: PiServerNetwork[] = [];

  const configuredNetwork = String(env.PI_NETWORK || '').trim().toLowerCase();
  if (configuredNetwork) {
    if (['mainnet', 'production'].includes(configuredNetwork)) candidates.push('MAINNET');
    else if (['testnet', 'sandbox'].includes(configuredNetwork)) candidates.push('SANDBOX');
    else return null;
  }

  const sandboxMode = String(env.PI_SANDBOX_MODE || '').trim().toLowerCase();
  if (sandboxMode) {
    if (['false', '0'].includes(sandboxMode)) candidates.push('MAINNET');
    else if (['true', '1'].includes(sandboxMode)) candidates.push('SANDBOX');
    else return null;
  }

  const legacyEnv = String(env.VITE_PI_ENV || '').trim().toLowerCase();
  if (legacyEnv) {
    if (['mainnet', 'production'].includes(legacyEnv)) candidates.push('MAINNET');
    else if (['testnet', 'sandbox'].includes(legacyEnv)) candidates.push('SANDBOX');
    else return null;
  }

  const legacySandbox = String(env.VITE_PI_SANDBOX || '').trim().toLowerCase();
  if (legacySandbox) {
    if (['false', '0'].includes(legacySandbox)) candidates.push('MAINNET');
    else if (['true', '1'].includes(legacySandbox)) candidates.push('SANDBOX');
    else return null;
  }

  if (candidates.length === 0) return null;
  if (candidates.some((candidate) => candidate !== candidates[0])) return null;

  const network = candidates[0];
  return { network, sandbox: network === 'SANDBOX' };
}

/**
 * Require an authoritative payment record to explicitly identify the same
 * Pi network as the deployment. Missing/unknown network data fails closed.
 */
export function matchesPiPaymentNetwork(
  paymentData: unknown,
  config: PiServerNetworkConfig
): boolean {
  if (!paymentData || typeof paymentData !== 'object') return false;
  const network = String((paymentData as { network?: unknown }).network || '').trim();
  const expectedNetwork = config.network === 'MAINNET' ? 'Pi Network' : 'Pi Testnet';
  return network === expectedNetwork;
}
