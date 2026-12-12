import { config } from '@server/config.ts';
import type {
  BankNodalWebhookPort,
  BankVerificationPort,
  PaymentsPort,
} from '@server/platform/ports.ts';
import {
  ManualOnlyBankVerificationAdapter,
  RazorpayXBankVerificationAdapter,
} from '@server/adapters/bank-verification-razorpayx.ts';
import {
  LocalTestPaymentsAdapter,
  RazorpayPaymentsAdapter,
} from '@server/adapters/payments-razorpay.ts';
import { Iso20022BankNodalAdapter } from '@server/adapters/bank-nodal-iso20022.ts';

let bankVerificationOverride: BankVerificationPort | null = null;
let paymentsPortOverride: PaymentsPort | null = null;
let bankNodalPortOverride: BankNodalWebhookPort | null = null;

let defaultPaymentsPort: PaymentsPort | null = null;
let defaultBankVerificationPort: BankVerificationPort | null = null;
const defaultBankNodalPort: BankNodalWebhookPort = new Iso20022BankNodalAdapter();

export function getBankVerificationPort(): BankVerificationPort {
  if (bankVerificationOverride) return bankVerificationOverride;
  if (!defaultBankVerificationPort) {
    if (config.BANK_VERIFICATION_PROVIDER === 'razorpayx') {
      defaultBankVerificationPort = new RazorpayXBankVerificationAdapter({
        keyId: config.RAZORPAYX_KEY_ID,
        keySecret: config.RAZORPAYX_KEY_SECRET,
        sourceAccountNumber: config.RAZORPAYX_ACCOUNT_NUMBER,
        apiBaseUrl: config.RAZORPAYX_API_BASE_URL,
      });
    } else {
      defaultBankVerificationPort = new ManualOnlyBankVerificationAdapter();
    }
  }
  return defaultBankVerificationPort;
}

export function getPaymentsPort(): PaymentsPort {
  if (paymentsPortOverride) return paymentsPortOverride;
  if (!defaultPaymentsPort) {
    if (config.PAYMENTS_PROVIDER === 'razorpay') {
      defaultPaymentsPort = new RazorpayPaymentsAdapter({
        keyId: config.RAZORPAY_KEY_ID,
        keySecret: config.RAZORPAY_KEY_SECRET,
        apiBaseUrl: config.RAZORPAY_API_BASE_URL,
      });
    } else {
      defaultPaymentsPort = new LocalTestPaymentsAdapter();
    }
  }
  return defaultPaymentsPort;
}

export function getBankNodalWebhookPort(): BankNodalWebhookPort {
  return bankNodalPortOverride ?? defaultBankNodalPort;
}

export function setBankVerificationPortForTests(port: BankVerificationPort | null): void {
  bankVerificationOverride = port;
}

export function setPaymentsPortForTests(port: PaymentsPort | null): void {
  paymentsPortOverride = port;
}

export function setBankNodalWebhookPortForTests(port: BankNodalWebhookPort | null): void {
  bankNodalPortOverride = port;
}

export function resetProviderOverridesForTests(): void {
  bankVerificationOverride = null;
  paymentsPortOverride = null;
  bankNodalPortOverride = null;
  defaultPaymentsPort = null;
  defaultBankVerificationPort = null;
}
