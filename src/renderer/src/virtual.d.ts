/** 构建期注入的 libpag WASM（base64），由 electron.vite.config.ts 的 libpagWasmPlugin 提供 */
declare module 'virtual:libpag-wasm' {
  const wasmBase64: string
  export default wasmBase64
}
