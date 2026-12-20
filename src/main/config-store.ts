/**
 * 应用配置的唯一存储：userData/app-config.json。
 *
 * 与成员库（database.json）分开：改一次设置就写盘，混在一个文件里得重写整库并 fsync
 * （备份 copy + write + fsync + rename），主进程同步阻塞；职责也各自单一。
 *
 * 迁移：旧版本把配置存在 database.json 的 `config` 字段，init() 在新文件缺失时接受
 * 调用方传入的 legacy（Database.takeLegacyConfig()），逐键校验后写新文件，调用方
 * 再 Database.dropLegacyConfig() 清旧字段。
 *
 * 导入无副作用：单例懒创建，init() 由 app.ts 显式调用；configPath 可注入便于测试。
 */
import type { AppConfig, ConfigKey } from '@common/app-config'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { assertConfigKey, CONFIG_DEFAULTS, isConfigKey, isConfigValueAllowed, parseConfigValue } from '@common/app-config'
import { app } from 'electron'
import { log } from './logger'
import { SafeJSONFileSync } from './safe-json-file-sync'

class ConfigStore {
  private static store: ConfigStore | null = null

  private readonly storage: SafeJSONFileSync<AppConfig>
  private readonly configPath: string
  private config!: AppConfig

  constructor(configPath?: string) {
    this.configPath = configPath ?? join(app.getPath('userData'), 'app-config.json')
    this.storage = new SafeJSONFileSync(this.configPath)
  }

  public static instance() {
    this.store ??= new ConfigStore()
    return this.store
  }

  /**
   * 读取配置并补齐默认值；只在文件缺失或内容变化时落盘（启动不做无谓 fsync）。
   * @param runtimeDefaults 平台相关默认值（如系统下载目录）：不能进共享 CONFIG_DEFAULTS，
   *   纯 Node 测试无法提供 app.getPath。
   * @param legacy 旧 database.json 的配置，仅当 app-config.json 不存在时作初值；
   *   已有新文件时完全忽略，避免旧值覆盖用户升级后的修改。
   */
  public init(runtimeDefaults: Partial<AppConfig> = {}, legacy?: unknown): void {
    if (!existsSync(dirname(this.configPath)))
      mkdirSync(dirname(this.configPath), { recursive: true })

    const stored = this.storage.read()
    // 装配期用宽类型承接动态键（联合键无法让 TS 证明「键-值」配对），逐键校验后再收窄回 AppConfig
    const config: Record<ConfigKey, string> = { ...CONFIG_DEFAULTS }
    for (const [key, value] of Object.entries(runtimeDefaults)) {
      if (isConfigKey(key) && typeof value === 'string' && value)
        config[key] = value
    }

    // 新文件存在时以它为准；否则用旧库配置（迁移），缺失/脏值一律回落默认值
    const source = stored ?? (legacy as Partial<Record<ConfigKey, unknown>> | undefined)
    if (source) {
      for (const key of Object.keys(CONFIG_DEFAULTS) as ConfigKey[]) {
        const value = source[key]
        // 枚举型键的旧值可能是已废弃的取值：一并当作未设置
        if (typeof value === 'string' && value !== '' && isConfigValueAllowed(key, value))
          config[key] = value
      }
    }
    this.config = config as AppConfig

    if (!stored || JSON.stringify(stored) !== JSON.stringify(this.config))
      this.storage.write(this.config)
    log('[config-store]配置文件路径', this.configPath)
  }

  /**
   * 读取配置：纯读，不写盘。init() 已补齐未设置的键，故恒返回生效值。
   */
  public getConfig<K extends ConfigKey>(key: K): AppConfig[K] {
    assertConfigKey(key)
    // 可选链是防御：漏调 init 时也该回落默认值，而不是抛 TypeError
    return this.config?.[key] || CONFIG_DEFAULTS[key]
  }

  /**
   * 写入配置：parseConfigValue 校验并收窄（IPC 只传裸字符串），通过后才落盘。
   */
  public setConfig<K extends ConfigKey>(key: K, value: AppConfig[K]) {
    const normalized = parseConfigValue(key, value)
    const next = { ...this.config, [key]: normalized }
    this.storage.write(next)
    this.config = next
  }
}

export { ConfigStore }
