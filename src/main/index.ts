import { app } from 'electron'

// 先取锁再加载 app.ts：ESM 静态 import 副作用先于模块体，故用动态 import 推迟。
if (app.requestSingleInstanceLock()) {
  void import('./app')
}
else {
  // 用 exit 而非 quit：quit 异步，期间后续代码仍会跑
  app.exit(0)
}
