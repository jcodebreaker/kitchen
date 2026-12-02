// Text helpers the job verbs share.
export const fence = (s: string) => {
  let f = "~~~~";
  while (s.includes(f)) f += "~";
  return f;
};
