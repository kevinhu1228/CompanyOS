/**
 * The `kortix_phone` connector's base URL: an identity, not an address. The
 * egress (`egress.ts`) hands every request for this origin to the phone action
 * server inside the API process (`channels/phone/actions.ts`); the name does not
 * resolve in DNS, so a request that bypassed the egress fails closed.
 */
export const PHONE_ACTION_ORIGIN = 'https://phone.kortix.internal';

export function isPhoneActionUrl(url: string | URL): boolean {
  try {
    return (typeof url === 'string' ? new URL(url) : url).origin === PHONE_ACTION_ORIGIN;
  } catch {
    return false;
  }
}
