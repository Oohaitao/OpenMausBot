// Apply to authored memory only. Source quotations and original records retain their language.
export function isEnglishMemory(text:string){
  return /[A-Za-z]/.test(text) && !/\p{Script=Han}/u.test(text);
}
