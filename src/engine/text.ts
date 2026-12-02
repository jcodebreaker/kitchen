// Text helpers the briefs share.

/** Pure: a fence of tildes that `s` doesn't contain, so quoted text can't end it. */
export const fence = (s: string) => {
  let f = "~~~~";
  while (s.includes(f)) f += "~";
  return f;
};
