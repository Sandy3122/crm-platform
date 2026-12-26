// M16-14c: "Pick from a list" for the API: the Google Ads reading client and the day's share of its limit, only when config
// `googleAdsLists` is on (Google approved the wider access for our project) and Google sign-in is set up. In production the real
// client (Google's host from production only); elsewhere the simulator, never a request.
import { GoogleListsQuota } from '../modules/adresult/index.ts';
import {
  createGoogleAdsRead,
  createSimulatedGoogleAdsRead,
  type GoogleAdsRead,
} from '../platform/adresults/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { Config } from '../platform/config/index.ts';
import type { WorkRegistry } from '../platform/work/index.ts';

export function googleListsOf(
  config: Pick<Config, 'googleAdsLists' | 'googleOAuth' | 'production'> & {
    http: Pick<Config['http'], 'publicBaseUrl' | 'rateLimit'>;
  },
  clock: Clock,
  registry: WorkRegistry,
  o: { read?: GoogleAdsRead } = {},
): { read: GoogleAdsRead; quota: GoogleListsQuota; registry: WorkRegistry } | undefined {
  if (!config.googleAdsLists || !config.googleOAuth || !config.http.publicBaseUrl) return undefined;
  const read =
    o.read ?? (config.production === true ? createGoogleAdsRead({ clock }) : createSimulatedGoogleAdsRead());
  return { read, quota: new GoogleListsQuota({ clock, copies: config.http.rateLimit?.copies }), registry };
}
