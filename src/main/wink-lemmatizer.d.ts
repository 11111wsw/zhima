declare module 'wink-lemmatizer' {
  interface LemmaFns {
    verb(word: string): string
    noun(word: string): string
    adjective(word: string): string
  }
  const lemmatizer: LemmaFns
  export default lemmatizer
}
