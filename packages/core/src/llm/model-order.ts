/**
 * How every model list orders models, in the web pickers and in the terminal. Browser apps import this file: keep it
 * free of other imports.
 */

/** What ordering needs to know about a model. The id may carry its provider and lab: `netlify/openai/gpt-6-sol`. */
export interface OrderableModel {
  id: string;
  /** ISO release date, when the catalog has one. */
  releaseDate?: string;
}

const DATE_SUFFIX = /(-\d{8}|-\d{4}-\d{2}-\d{2})$/;

/** A model's id as its lab's families are matched against: no lab, no alias `~`, no date, `.` as `-`. */
export const modelFamilyKey = (modelId: string): string =>
  (modelId.split('/').pop() ?? modelId).replace(/^~/, '').toLowerCase().replace(DATE_SUFFIX, '').replace(/\./g, '-');

/** An id without its version, so versions of a family sort together: `gpt-5.6-sol` and `gpt-6-sol` are `gpt-sol`. */
const familyName = (modelId: string) => modelFamilyKey(modelId).replace(/[\d-]+/g, '-');

/**
 * The version in a model's id: `claude-opus-5-6` is [5, 0.6]. Minors read as decimals, as labs number them: Grok 4.20
 * came out before Grok 4.3. Four digits or more are a snapshot's date (`kimi-k2-0905`), not a version.
 */
function modelVersion(modelId: string): number[] {
  const [major, ...minors] = (modelFamilyKey(modelId).match(/\d+/g) ?? []).filter(digits => digits.length < 4);
  return major ? [Number(major), ...minors.map(minor => Number(`0.${minor}`))] : [];
}

/** Compares two ids by the version they name, newest first. Only meaningful within a family. */
function compareModelVersions(a: string, b: string): number {
  const [aVersion, bVersion] = [modelVersion(a), modelVersion(b)];
  for (let i = 0; i < Math.max(aVersion.length, bVersion.length); i++) {
    const difference = (bVersion[i] ?? -1) - (aVersion[i] ?? -1);
    if (difference) return difference;
  }
  return 0;
}

/** Compares catalog release dates, newest first; unknown or invalid dates follow known dates. */
export function compareModelReleaseDates(a?: string, b?: string): number {
  const aTime = Date.parse(a ?? '');
  const bTime = Date.parse(b ?? '');
  const aKnown = Number.isFinite(aTime);
  const bKnown = Number.isFinite(bTime);
  if (aKnown && bKnown) return bTime - aTime;
  return Number(bKnown) - Number(aKnown);
}

const isDated = (model: OrderableModel) => Number.isFinite(Date.parse(model.releaseDate ?? ''));

/** The undated models whose version is above their family's latest dated one: released after the catalog was built. */
function newerThanCatalog(models: readonly OrderableModel[], familyOf: (modelId: string) => string) {
  const latestReleases = new Map<string, OrderableModel>();
  for (const model of models) {
    if (!isDated(model)) continue;
    const family = familyOf(model.id);
    const latest = latestReleases.get(family);
    if (!latest || compareModelReleaseDates(model.releaseDate, latest.releaseDate) < 0) {
      latestReleases.set(family, model);
    }
  }
  return new Set(
    models.filter(model => {
      if (isDated(model)) return false;
      const latest = latestReleases.get(familyOf(model.id));
      return latest !== undefined && compareModelVersions(model.id, latest.id) < 0;
    }),
  );
}

/**
 * A copy of the list, newest first: models too new to have a date, then dated ones, then the other undated ones by
 * family and version. It takes the whole list because an undated model is only new next to its family's dated ones.
 * `familyOf` replaces how ids group into families, for a caller that has its own.
 */
export function newestFirst<T extends OrderableModel>(
  models: readonly T[],
  familyOf: (modelId: string) => string = familyName,
): T[] {
  const newer = newerThanCatalog(models, familyOf);
  return models.toSorted(
    (a, b) =>
      Number(newer.has(b)) - Number(newer.has(a)) ||
      compareModelReleaseDates(a.releaseDate, b.releaseDate) ||
      familyOf(a.id).localeCompare(familyOf(b.id)) ||
      compareModelVersions(a.id, b.id) ||
      a.id.localeCompare(b.id),
  );
}
