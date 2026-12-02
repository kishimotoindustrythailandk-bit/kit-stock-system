export const DISPATCH_MASTER_QR_PREFIX = "KITMASTER|";

export function dispatchMasterQr(materialCode: string) {
  return DISPATCH_MASTER_QR_PREFIX + materialCode.trim().toUpperCase();
}

export function isDispatchMasterQr(raw: string) {
  return raw.trim().toUpperCase().startsWith(DISPATCH_MASTER_QR_PREFIX);
}

export function parseDispatchMasterQr(raw: string) {
  if (!isDispatchMasterQr(raw)) return null;
  const code = raw.trim().slice(DISPATCH_MASTER_QR_PREFIX.length).trim().toUpperCase();
  return code && code.length <= 160 && !/[|\x00-\x1f\x7f]/.test(code) ? code : null;
}
