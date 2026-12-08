import ConfigControl from '../lib/config/configControl.js';
import { renderMiaoHelpCard, normalizeMiaoStyle, resolveHelpDiyImageSource } from '../lib/help/miaoHelpRenderer.js';
import fs from 'fs';
import path from 'path';
import Path from '../constants/path.js';

const HELP_DIY_FILE = path.join(Path.config, 'help-diy.json');
const LEGACY_HELP_DIY_FILE = path.join(process.cwd(), 'data', 'crystelf', 'help-diy.json');
const WEB_CONSOLE_PUBLIC_DIR = path.join(Path.lib, 'webConsole', 'public');
const HELP_DIY_UPLOAD_DIR = path.join(WEB_CONSOLE_PUBLIC_DIR, 'uploads', 'help-diy');
const DEFAULT_HELP_IMAGE = '/uploads/help-diy/default-help-navigation.png';

function sanitizeHelpDiyImageValue(value = '') {
  const raw = String(value || '').trim();
  return resolveHelpDiyImageSource(raw, HELP_DIY_UPLOAD_DIR) ? raw : '';
}

function getWebConsoleDisplayUrl() {
  const config = ConfigControl.get('config') || {};
  const rawHost = String(config.webConsoleHost || '0.0.0.0').trim() || '0.0.0.0';
  const host = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost;
  const port = Number(config.webConsolePort) || 27891;
  return `http://${host}:${port}/`;
}

function safeReadHelpDiyFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const payload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
  } catch {
    return null;
  }
}

function getDefaultHelpContent() {
  const webConsoleUrl = getWebConsoleDisplayUrl();
  return {
    home: {
      // miao 卡片：实时渲染，版本号自动跟随插件，改文案即生效（无需重新出图）
      mode: 'miao',
      text: [
        '灵晶插件帮助导航',
        '━━━━━━━━━━━━',
        '',
        '分类帮助',
        '- [artd:kpi-bot] #灵晶帮助 AI  对话、工具、画像与好感',
        '- [artd:kpi-layers] #灵晶帮助 管理  验证、欢迎、总结与头衔',
        '- [artd:kpi-image] #灵晶帮助 娱乐  早报、点歌、RSS 与互动',
        '- [artd:kpi-fail] #灵晶帮助 调试  控制台、日志与排查入口',
        '- [artd:nav-系统设置] #灵晶帮助 运维  健康、水位、备份与日报',
        '',
        'AI 对话',
        '- [artd:kpi-bot] @机器人  直接提问或连续聊天',
        '- [artd:top-close] #重置对话  清空当前会话',
        '- [artd:kpi-health] #查看会话状态  检查上下文',
        '- [artd:top-search] #查看知识命中  查看检索结果',
        '- [artd:kpi-zap] #查看工具调用  联网与 skills',
        '- [artd:kpi-chart] #查看用户画像  画像与好感排行',
        '- [artd:top-close] #重置好感度  清空好感记录',
        '- [artd:kpi-version] #今日AI用量  查看当日消耗',
        '',
        'AI 创作',
        '- [artd:kpi-image] #灵晶改图 描述  修改消息中的图片',
        '- [artd:kpi-layers] #灵晶融合 描述  两张图合成一张',
        '- [artd:top-bell] #合成语音 内容  文字转语音',
        '- [artd:kpi-bot] #灵晶语音模型  查看当前语音模型',
        '- [artd:nav-系统设置] #灵晶切换语音模型 名称  更换模型',
        '- [artd:top-close] #灵晶重置语音模型  恢复默认',
        '',
        'Agent 任务',
        '- [artd:kpi-zap] #zcode 任务  全权限执行代码任务',
        '- [artd:kpi-shield] #zcode只读 任务  只分析不修改',
        '- [artd:kpi-health] #zcode状态  查看任务与会话',
        '- [artd:nav-更新日志] #zcode回滚  撤销文件改动',
        '- [artd:top-close] #zcode新会话  开启全新上下文',
        '- [artd:kpi-bot] #agent 任务  QQ 侧提交任务',
        '- [artd:nav-系统设置] #切换agent opencode  换后端',
        '- [artd:top-check] #agent开关  启用或关闭桥',
        '- [artd:nav-文件夹] #agent工作区  查看或切换工作区',
        '',
        '群管理',
        '- [artd:top-check] #开启验证  关闭用 #关闭验证',
        '- [artd:nav-系统设置] #切换验证模式  调整入群验证',
        '- [artd:kpi-fail] #设置验证次数 N  答错几次撤回',
        '- [artd:kpi-image] #设置欢迎文案  设置新人欢迎',
        '- [artd:top-search] #查看欢迎  查看当前欢迎语',
        '- [artd:kpi-layers] #群总结  生成本群今日总结',
        '- [artd:top-menu] #申请头衔  提交群头衔申请',
        '- [artd:top-bell] #头衔申请列表  管理待审申请',
        '- [artd:top-check] #同意头衔  批准申请',
        '- [artd:top-close] #拒绝头衔  驳回申请',
        '',
        '内容娱乐',
        '- [artd:kpi-version] 60s / 早报  获取每日资讯',
        '- [artd:top-bell] 早安 / 晚安  日常互动',
        '- [artd:top-search] #点歌 歌名  搜索歌曲',
        '- [artd:top-check] #听 1  播放搜索结果',
        '- [artd:kpi-layers] #rss添加  列表用 #rss列表',
        '- [artd:top-close] #rss移除 N  删除订阅',
        '- [artd:kpi-image] #回应 内容  设置回应内容',
        '- [artd:kpi-bot] #灵晶 开启 戳一戳  功能开关',
        '',
        '微信与控制台',
        '- [artd:kpi-bot] #微信机器人登录  扫码登录微信桥',
        '- [artd:kpi-health] #微信机器人状态  查看连接状态',
        '- [artd:kpi-fail] #微信机器人诊断  排查连接问题',
        '- [artd:nav-系统设置] #灵晶登录  获取控制台登录链接',
        '- [artd:top-close] #agent停止  取消运行中的任务',
        '',
        '运维监控',
        '- [artd:kpi-health] #灵晶健康报告  运行健康检查',
        '- [artd:kpi-chart] #灵晶水位  磁盘内存与 Redis',
        '- [artd:kpi-version] #灵晶晨报  每日运行简报',
        '- [artd:kpi-chart] #AI周报  一周用量汇总',
        '- [artd:kpi-shield] #群风控日报  群管风控统计',
        '- [artd:kpi-layers] #灵晶备份列表  查看配置备份',
        '- [artd:top-check] #灵晶立即备份  立刻备份一次',
        '- [artd:kpi-fail] #灵晶排查日志  AI 分析错误日志',
        '',
        '调试排查',
        '- [artd:nav-系统设置] 控制台  配置、日志、会话与用量',
        '- [artd:kpi-shield] 图片监控  群管理、Help DIY 集中管理',
        '- [artd:kpi-health] #查看会话状态  定位上下文问题',
        '- [artd:kpi-zap] #查看工具调用  排查联网与 skills',
        '- [artd:nav-更新日志] #更新灵晶  拉取插件更新',
        '- [artd:top-close] #强制更新灵晶  忽略版本检查',
        '- [artd:kpi-version] #灵晶查看更新日志  查看变更',
        '- [artd:kpi-fail] #查看进程  主人专用',
        '- [artd:top-close] #杀死PID 1234  主人专用',
        '',
        '状态与入口',
        '- [artd:kpi-bot] #灵晶状态  查看运行状态',
        '- [artd:kpi-chart] #灵晶 功能状态  查看功能开关',
        '- [artd:top-menu] #灵晶命令列表  列出全部命令',
        '- [artd:kpi-zap] #灵晶修复依赖  自动修复缺失依赖',
        `- [artd:nav-系统设置] 控制台地址  ${webConsoleUrl}`,
        '- [artd:nav-更新日志] 帮助设计  可自定义本卡片内容',
      ].join('\n'),
      // 保留静态图地址：用户可在 Help DIY 里切回「图片发送」模式
      image: DEFAULT_HELP_IMAGE,
    },
    categories: {
      ai: {
        mode: 'text',
        text: [
          '灵晶帮助 · AI 对话',
          '━━━━━━━━━━━━',
          '',
          '触发',
          '- @机器人 + 问题',
          '- 机器人昵称 + 问题',
          '- 私聊直接发送问题',
          '',
          '会话命令',
          '- #重置对话 / #重置会话',
          '- #查看会话状态',
          '- #查看知识命中',
          '- #查看工具调用',
          '',
          '用户数据',
          '- #查看好感度',
          '- #好感排行',
          '- #查看用户画像',
          '',
          '用量查询',
          '- #今日AI用量',
          '',
          '能力',
          '- 联网搜索',
          '- 网页正文读取',
          '- 多模态图片理解',
          '- 表情包与语音回复',
          '- HTTP skills 工具调用',
          '',
          '提示',
          '- 使用前请确认 AI 接口、模型和工具配置可用',
        ].join('\n'),
        image: '',
      },
      manage: {
        mode: 'text',
        text: [
          '灵晶帮助 · 群管理',
          '━━━━━━━━━━━━',
          '',
          '本群群管',
          '- #灵晶开启群管理',
          '- #灵晶关闭群管理',
          '',
          '入群验证',
          '- #开启验证',
          '- #关闭验证',
          '- #切换验证模式',
          '- #设置验证提示模式开启',
          '- #设置验证困难模式开启',
          '- #设置验证次数3',
          '- #重新验证 @某人',
          '- #绕过验证 @某人',
          '',
          '入群欢迎',
          '- #设置欢迎文案 欢迎词',
          '- #设置欢迎图片',
          '- #查看欢迎',
          '- #清除欢迎',
          '',
          '群运营',
          '- #群总结',
          '- #申请头衔 你的头衔',
          '- #头衔申请列表',
          '- #同意头衔 编号',
          '- #拒绝头衔 编号 理由',
          '- #取消头衔申请',
          '',
          '功能开关',
          '- #灵晶 开启/关闭 戳一戳',
          '- #灵晶 开启/关闭 表情回复',
          '- #灵晶 开启/关闭 早晚安',
          '- #灵晶 开启/关闭 帮助',
          '- #灵晶 功能状态',
          '',
          '说明',
          '- 群管理命令通常需要群主或管理员权限',
          '- 群头衔发放需要机器人具备对应群权限',
          '- 功能开关仅群主、管理员或主人可执行',
        ].join('\n'),
        image: '',
      },
      fun: {
        mode: 'text',
        text: [
          '灵晶帮助 · 内容娱乐',
          '━━━━━━━━━━━━',
          '',
          '日常互动',
          '- 60s / 早报',
          '- 早安 / 晚安',
          '- 戳一戳机器人',
          '- #回应 内容',
          '',
          '点歌',
          '- #点歌 歌名',
          '- #听 歌名',
          '- #听 1',
          '',
          'RSS',
          '- #rss添加 订阅地址',
          '- #rss列表',
          '- #rss移除0',
          '- #rss拉取 订阅地址',
          '',
          '提示',
          '- RSS 和点歌需要对应功能开关启用',
        ].join('\n'),
        image: '',
      },
      debug: {
        mode: 'text',
        text: [
          '灵晶帮助 · 调试排查',
          '━━━━━━━━━━━━',
          '',
          '控制台',
          `- 地址：${webConsoleUrl}`,
          '- #灵晶登录',
          '- 配置、日志、会话、画像、好感和用量',
          '- 图片监控、群管理、Help DIY 与 Skills 设置',
          '',
          '运维速查（主人）',
          '- #灵晶健康报告',
          '- #灵晶备份列表',
          '- #灵晶立即备份',
          '- #灵晶任务',
          '- #灵晶水位 / #灵晶水位阈值 磁盘 85',
          '- #灵晶重启 → 3 分钟内发「确认重启灵晶」（私聊或任意群均可确认）',
          '',
          '群内排查',
          '- #查看会话状态',
          '- #查看知识命中',
          '- #查看工具调用',
          '- #灵晶状态',
          '- #今日AI用量',
          '- #AI周报',
          '- #群风控日报（管理员）',
          '- #查看进程（主人）',
          '- #杀死PID 1234（主人）',
          '- #灵晶查看更新日志',
          '- #灵晶排查日志',
          '- #灵晶修复依赖',
          '- #灵晶修复依赖状态',
          '- #修复依赖',
          '- 确认修复依赖',
          '- 取消修复依赖',
          '- #更新灵晶',
          '- #强制更新灵晶',
          '- 确认强制更新灵晶',
          '- 取消强制更新灵晶',
          '',
          '建议',
          '- 接口异常先看控制台日志和 AI 用量日志',
          '- 外网控制台务必设置强口令并限制访问来源',
        ].join('\n'),
        image: '',
      },
      ops: {
        mode: 'text',
        text: [
          '灵晶帮助 · 运维监控',
          '━━━━━━━━━━━━',
          '',
          '健康与资源',
          '- #灵晶健康报告',
          '- #灵晶水位',
          '- #灵晶水位阈值 磁盘 85',
          '- #灵晶水位阈值 内存 90',
          '- #灵晶水位阈值 Redis 80',
          '',
          '日报与周报',
          '- #灵晶晨报',
          '- #灵晶发晨报',
          '- #AI周报',
          '- #群风控日报',
          '',
          '备份与任务',
          '- #灵晶备份列表',
          '- #灵晶立即备份',
          '- #灵晶任务',
          '',
          '日志与进程（主人）',
          '- #灵晶排查日志',
          '- #查看进程',
          '- #杀死PID 1234',
          '- #灵晶重启',
          '- 确认重启灵晶',
          '',
          '建议',
          '- 水位告警先看控制台「性能监测」定位占用来源',
          '- 备份建议开启定时备份，并定期验证恢复流程',
          '- #灵晶排查日志 会调用 AI 分析最近错误日志',
        ].join('\n'),
        image: '',
      },
    },
  };
}

export default class CrystelfHelp extends plugin {
  constructor() {
    super({
      name: 'crystelf-help',
      dsc: '灵晶插件帮助',
      event: 'message',
      priority: -1000,
      rule: [
        {
          reg: '^#灵晶帮助(?:\\s*(.+))?$',
          fnc: 'showHelp',
        },
      ],
    });
  }

  async showHelp(e) {
    if (!ConfigControl.get()?.config?.help) {
      return;
    }

    const rawCategory = e.msg.replace(/^#灵晶帮助/, '').trim().toLowerCase();
    const category = this.normalizeCategory(rawCategory);
    const content = this.getHelpContent();

    if (category) {
      return this.replyHelpBlock(e, this.buildCategoryHelp(category, content), content.miaoStyle);
    }

    return this.replyHelpBlock(e, content.home, content.miaoStyle);
  }

  async replyHelpBlock(e, block, style) {
    if (block?.mode === 'miao' && String(block?.text || '').trim()) {
      try {
        const imagePath = await this.renderMiaoHelpImage(block.text, style);
        return await e.reply(segment.image(imagePath));
      } catch (error) {
        logger.warn(`[help] 帮助卡片渲染失败，回退静态图或文本: ${error.message}`);
      }
    }
    if (block?.mode === 'image' && block?.image) {
      const imageSource = resolveHelpDiyImageSource(block.image, HELP_DIY_UPLOAD_DIR);
      if (imageSource) {
        return e.reply(segment.image(imageSource));
      }
    }
    return e.reply(block?.text || '未找到帮助内容。', true);
  }

  async renderMiaoHelpImage(text = '', style = this.getHelpContent().miaoStyle) {
    const outputDir = path.join(process.cwd(), 'temp', 'crystelf-plugin', 'help-miao');
    await fs.promises.mkdir(outputDir, { recursive: true });
    const outputPath = path.join(outputDir, `help-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`);
    await renderMiaoHelpCard(text, { outputPath, style, uploadDir: HELP_DIY_UPLOAD_DIR });
    return outputPath;
  }

  normalizeHelpBlock(block, fallbackText = '') {
    if (typeof block === 'string') {
      return { mode: 'text', text: block || fallbackText, image: '' };
    }
    const image = sanitizeHelpDiyImageValue(block?.image);
    const text = String(block?.text || fallbackText || '').trim();
    let mode = ['image', 'miao'].includes(block?.mode) ? block.mode : 'text';
    //喵喵卡片必须有文本可渲染，否则回退静态图或文本
    if (mode === 'miao' && !text) {
      mode = image ? 'image' : 'text';
    }
    return { mode, text, image };
  }

  getHelpContent() {
    const defaults = getDefaultHelpContent();
    const custom = ConfigControl.get('help-diy')
      || safeReadHelpDiyFile(HELP_DIY_FILE)
      || safeReadHelpDiyFile(LEGACY_HELP_DIY_FILE)
      || {};
    if (custom.enabled !== true) {
      return defaults;
    }
    return {
      miaoStyle: normalizeMiaoStyle(custom.miaoStyle),
      home: this.normalizeHelpBlock(custom.home, defaults.home.text),
      categories: {
        ai: this.normalizeHelpBlock(custom?.categories?.ai, defaults.categories.ai.text),
        manage: this.normalizeHelpBlock(custom?.categories?.manage, defaults.categories.manage.text),
        fun: this.normalizeHelpBlock(custom?.categories?.fun, defaults.categories.fun.text),
        debug: this.normalizeHelpBlock(custom?.categories?.debug, defaults.categories.debug.text),
        // 运维分类是新增的：老配置里没有这个键，用默认内容兜底
        ops: this.normalizeHelpBlock(custom?.categories?.ops, defaults.categories.ops.text),
      },
    };
  }

  normalizeCategory(raw = '') {
    if (!raw) return '';
    if (['ai', '智能', '对话', '聊天', '模型', '工具'].includes(raw)) return 'ai';
    if (['管理', '群管理', 'admin', 'group', '验证', '欢迎', '总结', '头衔'].includes(raw)) return 'manage';
    if (['娱乐', '内容', 'music', 'rss', 'fun', '点歌', '早报', '互动'].includes(raw)) return 'fun';
    if (['调试', '排查', '日志', 'webui', '控制台', 'sandbox', 'debug'].includes(raw)) return 'debug';
    if (['运维', '监控', 'ops', '健康', '备份', '水位', '日报', '周报', '晨报'].includes(raw)) return 'ops';
    return '';
  }

  buildCategoryHelp(category, content = this.getHelpContent()) {
    return content?.categories?.[category] || { mode: 'text', text: '未找到对应帮助分类。', image: '' };
  }
}
