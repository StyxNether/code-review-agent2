// highlight.js ships per-language CommonJS modules without matching .d.ts
// files under its `./lib/languages/*` export; declare each curated grammar
// explicitly so missing or misspelled imports still fail typechecking.
declare module 'highlight.js/lib/languages/bash' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
declare module 'highlight.js/lib/languages/c' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
declare module 'highlight.js/lib/languages/cpp' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
declare module 'highlight.js/lib/languages/css' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
declare module 'highlight.js/lib/languages/go' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
declare module 'highlight.js/lib/languages/java' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
declare module 'highlight.js/lib/languages/javascript' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
declare module 'highlight.js/lib/languages/json' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
declare module 'highlight.js/lib/languages/markdown' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
declare module 'highlight.js/lib/languages/python' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
declare module 'highlight.js/lib/languages/rust' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
declare module 'highlight.js/lib/languages/sql' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
declare module 'highlight.js/lib/languages/typescript' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
declare module 'highlight.js/lib/languages/xml' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
declare module 'highlight.js/lib/languages/yaml' {
  const grammar: import('highlight.js').LanguageFn;
  export default grammar;
}
