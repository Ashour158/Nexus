import { MoyasarPaymentAdapter } from './moyasar.adapter.js';
import { TapPaymentAdapter } from './tap.adapter.js';
import type {
  RegionalPaymentGatewayAdapter,
  RegionalPaymentProvider,
} from './types.js';

export * from './types.js';
export * from './moyasar.adapter.js';
export * from './tap.adapter.js';

const GATEWAYS: Record<RegionalPaymentProvider, RegionalPaymentGatewayAdapter> = {
  MOYASAR: new MoyasarPaymentAdapter(),
  TAP: new TapPaymentAdapter(),
};

export function getRegionalPaymentGateway(
  provider: RegionalPaymentProvider | string
): RegionalPaymentGatewayAdapter {
  const key = provider.trim().toUpperCase() as RegionalPaymentProvider;
  const adapter = GATEWAYS[key];
  if (!adapter) {
    throw new Error(`Unsupported regional payment gateway: ${provider}`);
  }
  return adapter;
}
