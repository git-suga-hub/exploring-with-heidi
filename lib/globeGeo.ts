import type { Feature, MultiPolygon, Polygon } from "geojson";

export function getFeatureIso2(feature: Feature<Polygon | MultiPolygon>): string | null {
  const p = feature.properties as Record<string, unknown> | null;
  if (!p) return null;
  const override = p.GAME_CODE as string | undefined;
  if (override) return override.toLowerCase();
  const iso = (p.ISO_A2_EH as string) || (p.ISO_A2 as string);
  if (!iso || iso === "-99" || iso === "AQ") return null;
  return iso.toLowerCase();
}

export type HuntMapLabel = { name: string; lat: number; lng: number };
type HuntMapFeature = Feature<Polygon | MultiPolygon>;
export function getHuntLabels(feature: HuntMapFeature): HuntMapLabel[] {
  const p = feature.properties as { GAME_LABELS?: HuntMapLabel[] } | null;
  return (p?.GAME_LABELS ?? []).filter(label => Number.isFinite(label.lat) && Number.isFinite(label.lng));
}
export function getHuntMapPosition(
  country: { code: string; lat: number; lng: number },
  features: HuntMapFeature[],
  marker = false
): {lat: number; lng: number} {
  const feature = features.find(f => getFeatureIso2(f) === country.code);
  if (!feature) return country;
  const p = feature.properties as { GAME_VIEW?: {lat: number; lng: number} } | null;
  // The camera for Malaysia deliberately spans both halves; markers are always on land.
  if (!marker && p?.GAME_VIEW) return p.GAME_VIEW;
  return getHuntLabels(feature)[0] ?? country;
}
