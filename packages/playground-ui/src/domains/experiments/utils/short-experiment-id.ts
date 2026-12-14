/** The first 8 characters of an experiment id, for a crumb that has no name to show. */
export const shortIdOf = (experimentId: string) =>
  experimentId.length > 8 ? `${experimentId.slice(0, 8)}...` : experimentId;
