import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

/**
 * A host with both IPv4 and IPv6 addresses is tried one address at a time, and Node's default gives each
 * only a fraction of a second. Over a slow link every attempt is dropped and fetch fails with a connect
 * timeout although curl connects. Give each address longer; a larger value already set is kept.
 */
export function allowSlowConnects(ms = 2_500) {
  setDefaultAutoSelectFamilyAttemptTimeout(Math.max(getDefaultAutoSelectFamilyAttemptTimeout(), ms));
}
