import { TOKEN_CONFIG } from '../src/config/tokens.ts';

export interface BankTransferDetails {
  bankName: string;
  clabe: string;
  accountHolder: string;
  concept: string;
  amountMxn: number;
  durationDays: number;
}

export interface BankSecretsResult {
  configured: boolean;
  missingFields: string[];
  details: BankTransferDetails | null;
}

const EXCLUDED_ENV_KEYS = new Set([
  'GEMINI_API_KEY',
  'APP_URL',
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_WEBHOOK_SECRET',
  'MS_CLIENT_ID',
  'MS_CLIENT_SECRET',
  'TOKEN_ENCRYPTION_KEY',
  'ADMIN_EMAIL',
  'PORT',
  'NODE_ENV',
]);

function readEnvByCandidates(exactNames: string[], fallbackPattern?: RegExp, excludePattern?: RegExp): string {
  for (const name of exactNames) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }

  // Case-insensitive match for exact names
  const upperSet = new Set(exactNames.map((n) => n.toUpperCase()));
  for (const [key, rawVal] of Object.entries(process.env)) {
    if (EXCLUDED_ENV_KEYS.has(key)) continue;
    if (upperSet.has(key.toUpperCase())) {
      const val = rawVal?.trim();
      if (val) return val;
    }
  }

  if (fallbackPattern) {
    for (const [key, rawVal] of Object.entries(process.env)) {
      if (EXCLUDED_ENV_KEYS.has(key)) continue;
      if (excludePattern && excludePattern.test(key)) continue;
      if (fallbackPattern.test(key)) {
        const val = rawVal?.trim();
        if (val) return val;
      }
    }
  }

  return '';
}

export function getBankDetailsFromSecrets(): BankSecretsResult {
  const bankName = readEnvByCandidates(
    [
      'BANK_NAME',
      'PAYMENT_BANK_NAME',
      'PAYMENT_BANK',
      'PAGO_BANCO',
      'TRANSFER_BANK',
      'TRANSFER_BANCO',
      'SPEI_BANK_NAME',
      'SPEI_BANK',
      'SPEI_BANCO',
      'BANCO',
      'BANCO_NOMBRE',
      'NOMBRE_BANCO',
      'NOMBRE_DEL_BANCO',
      'INSTITUCION_BANCARIA',
      'BANK_INSTITUTION',
      'BANK',
    ],
    /(^|_)(BANK_NAME|BANCO|BANK|INSTITUCION)($|_)/i,
    /CLABE|TITULAR|HOLDER|BENEFICIAR|OWNER|CONCEPT|ACCOUNT|CUENTA|TOKEN|KEY|SECRET|URL|ID|RECIPIENT/i,
  );

  const clabe = readEnvByCandidates(
    [
      'BANK_CLABE',
      'CLABE',
      'PAGO_CLABE',
      'PAYMENT_CLABE',
      'TRANSFER_CLABE',
      'SPEI_CLABE',
      'CLABE_INTERBANCARIA',
      'CUENTA_CLABE',
      'BANK_ACCOUNT_CLABE',
      'BANK_ACCOUNT',
      'CUENTA_BANCARIA',
      'NUMERO_CUENTA',
      'SPEI_CUENTA',
    ],
    /CLABE|CUENTA_BANCARIA|BANK_ACCOUNT_NUMBER/i,
    /TOKEN|SECRET|URL|HOLDER|TITULAR/i,
  );

  const accountHolder = readEnvByCandidates(
    [
      'BANK_ACCOUNT_HOLDER',
      'BANK_HOLDER',
      'ACCOUNT_HOLDER',
      'PAYMENT_ACCOUNT_HOLDER',
      'PAYMENT_HOLDER',
      'PAGO_TITULAR',
      'TRANSFER_HOLDER',
      'TRANSFER_TITULAR',
      'SPEI_HOLDER',
      'SPEI_TITULAR',
      'TITULAR',
      'TITULAR_CUENTA',
      'NOMBRE_TITULAR',
      'NOMBRE_DEL_TITULAR',
      'BANK_TITULAR',
      'BANK_OWNER',
      'BANK_OWNER_NAME',
      'BENEFICIARIO',
      'BANK_BENEFICIARY',
      'DESTINATARIO',
      'BANK_RECIPIENT',
    ],
    /TITULAR|HOLDER|BENEFICIAR|BANK_OWNER|DESTINATARIO|RECIPIENT/i,
    /TOKEN|KEY|SECRET|URL/i,
  );

  const concept =
    readEnvByCandidates(
      [
        'BANK_CONCEPT',
        'PAYMENT_CONCEPT',
        'PAGO_CONCEPTO',
        'TRANSFER_CONCEPT',
        'SPEI_CONCEPT',
        'CONCEPTO',
        'CONCEPTO_PAGO',
        'CONCEPTO_SUGERIDO',
        'CONCEPTO_TRANSFERENCIA',
      ],
      /(^|_)(BANK_CONCEPT|PAYMENT_CONCEPT|PAGO_CONCEPTO|SPEI_CONCEPT|CONCEPTO)($|_)/i,
      /TOKEN|KEY|SECRET|URL/i,
    ) || TOKEN_CONFIG.payment.defaultConcept;

  const missingFields: string[] = [];
  if (!bankName) missingFields.push('Banco (BANK_NAME)');
  if (!clabe) missingFields.push('CLABE (BANK_CLABE)');
  if (!accountHolder) missingFields.push('Nombre del titular (BANK_ACCOUNT_HOLDER)');

  if (missingFields.length > 0) {
    return {
      configured: false,
      missingFields,
      details: null,
    };
  }

  return {
    configured: true,
    missingFields: [],
    details: {
      bankName,
      clabe,
      accountHolder,
      concept,
      amountMxn: TOKEN_CONFIG.payment.priceMxn,
      durationDays: TOKEN_CONFIG.payment.durationDays,
    },
  };
}
