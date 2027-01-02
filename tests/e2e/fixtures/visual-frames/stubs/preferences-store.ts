const values: Record<string, unknown> = {};
export const setPreferenceForTest = (key: string, value: unknown) => { values[key] = value; };
export const getPreferenceCached = (key: string) => values[key];
