import { COUNTRIES, UK_NATIONS, type Country } from "@/lib/countries";
import { getFlagImageUrl } from "@/lib/flags";

// The four UK constituent countries are individual choices in Hunting Heidi.
// Antarctica is not a country, and the grouped US Minor Outlying Islands lack a selectable game shape.
// Scoped to this game: the world flags/capitals games retain their existing pools.
const england: Country = { code: "gb-eng", name: "England", continent: "Europe", lat: 52.60981, lng: -1.402032, fact: "England is one of the four countries of the United Kingdom. Its capital is London." };
export const HUNT_COUNTRIES = [...COUNTRIES.filter(c => !["gb","aq","um"].includes(c.code)), england, ...UK_NATIONS].sort((a,b) => a.name.localeCompare(b.name, "en"));
export const HUNT_COUNTRIES_BY_CODE: Record<string, Country> = Object.fromEntries(HUNT_COUNTRIES.map(c => [c.code, c]));
export function getHuntingFlagImageUrl(code: string, width = 80): string {
  const key = code.toLowerCase();
  // Northern Ireland has no separate official national flag; show the UK flag.
  if (key === "gb-nir") return getFlagImageUrl("gb", width);
  if (["gb-eng","gb-sct","gb-wls"].includes(key)) return `https://flagcdn.com/w${width}/${key}.png`;
  return getFlagImageUrl(key,width);
}
export function huntingFlagAlt(country: Country): string {
  return country.code === "gb-nir" ? "United Kingdom flag (Northern Ireland)" : `Flag of ${country.name}`;
}
