/**
 * The countries we serve or may open (docs-yellowcard-design.md 1.1), with the spellings a provider's record may use. A
 * country that is not here is not recognised, which only ever closes something.
 */
const COUNTRIES = {
  BF: ['BFA', 'Burkina Faso'],
  BJ: ['BEN', 'Benin'],
  BW: ['BWA', 'Botswana'],
  CD: [
    'COD',
    'Democratic Republic of the Congo',
    'DR Congo',
    'Congo - Kinshasa',
  ],
  CG: ['COG', 'Republic of the Congo', 'Congo - Brazzaville'],
  CI: ['CIV', "Côte d'Ivoire", 'Ivory Coast'],
  CM: ['CMR', 'Cameroon'],
  ET: ['ETH', 'Ethiopia'],
  GA: ['GAB', 'Gabon'],
  GH: ['GHA', 'Ghana'],
  KE: ['KEN', 'Kenya'],
  ML: ['MLI', 'Mali'],
  MW: ['MWI', 'Malawi'],
  NG: ['NGA', 'Nigeria'],
  RW: ['RWA', 'Rwanda'],
  SN: ['SEN', 'Senegal'],
  TG: ['TGO', 'Togo'],
  TZ: ['TZA', 'Tanzania', 'United Republic of Tanzania'],
  UG: ['UGA', 'Uganda'],
  ZA: ['ZAF', 'South Africa'],
  ZM: ['ZMB', 'Zambia'],
} as const satisfies Record<string, readonly string[]>;

export type ServedCountry = keyof typeof COUNTRIES;

/** Letters only, without accents or case. */
function spelling(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[^\p{L}]/gu, '')
    .toUpperCase();
}

const BY_SPELLING: ReadonlyMap<string, ServedCountry> = new Map(
  (Object.keys(COUNTRIES) as ServedCountry[]).flatMap((code) =>
    [code, ...COUNTRIES[code]].map((name) => [spelling(name), code] as const),
  ),
);

/** The country a code (two or three letters) or an English name means, or null. "Congo" alone is either, so null. O(length). */
export function servedCountry(text: string): ServedCountry | null {
  return BY_SPELLING.get(spelling(text)) ?? null;
}
