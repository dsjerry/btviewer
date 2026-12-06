// 主进程侧的查询清洗入口。纯函数实现放在 src/services（渲染层也要用来填默认搜索词），
// 这里保持 electron/subtitles 的域边界，并作为主进程唯一的 import 入口。
export { cleanSubtitleQuery, type CleanedSubtitleQuery } from '../../src/services/subtitle-query'
