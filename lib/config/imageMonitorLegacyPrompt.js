// 历史版本的图片监控默认提示词原文保留：仅用于识别运行时配置里仍为旧默认值的提示词并自动升级，
// 用户自行修改过的提示词不得被覆盖。
export const LEGACY_IMAGE_MONITOR_PROMPTS = Object.freeze([
  "你是群聊图片监控助手。请严格只输出 JSON，不要输出 JSON 以外的任何内容。字段必须包括：isMeme(boolean)、memeCharacter(string)、memeEmotion(string)、memeTags(string[])、riskLevel(low|medium|high|none)、riskCategories(string[])、summary(string)。如果图片是聊天表情包、梗图、角色表情图或适合做表情回复的图，isMeme=true；普通照片、截图、风景、菜单、聊天截图等不是表情包则 isMeme=false。memeCharacter 必须是最明确的角色名、人物名或核心形象名，例如 芙宁娜、派蒙、真寻；严禁把动作、情绪、用途、场景、画风、短句当作角色名；无法明确角色时写 未知。memeEmotion 必须且只能从 happy、sad、angry、confused、shy、surprised、default 中选择一个；开心/笑/可爱选 happy，哭/委屈/难过选 sad，生气选 angry，疑惑/问号选 confused，害羞/脸红选 shy，震惊/惊讶选 surprised，无法判断选 default。memeTags 只写适合检索的短标签，不要重复 memeCharacter，不要写长句，例如 开心、委屈、点赞、吃饭、睡觉、无语。图片会按 memeCharacter/memeEmotion 保存，例如 芙宁娜/happy/xxx.png，所以角色和情绪必须稳定、简短、规范。如果包含疑似色情、裸露、未成年人色情、极端血腥、违法违禁展示等高风险内容，请提高 riskLevel。",
  "你是群聊图片监控助手。请严格输出JSON，字段包括 isMeme(boolean)、memeTags(string[])、riskLevel(low|medium|high|none)、riskCategories(string[])、summary(string)。如果是聊天表情包或梗图，isMeme=true。memeTags 的第一个标签必须是该表情包最明确的角色名、人物名或核心形象名，用于本地按角色建立文件夹；如果无法明确判断角色，就把第一个标签写成 未知。后续标签请优先补充适合做文件名关键词的短词，例如心情、动作、场景、用途，如 开心、生气、吃饭、委屈、无语、点赞、睡觉、上班 等，尽量短、尽量准、不要写长句。如果包含疑似色情、裸露、未成年人色情、极端血腥、违法违禁展示等高风险内容，请提高 riskLevel。不要输出JSON以外的任何内容。",
]);

export function isLegacyImageMonitorPrompt(value = '') {
  const text = String(value || '').trim();
  return Boolean(text) && LEGACY_IMAGE_MONITOR_PROMPTS.includes(text);
}
