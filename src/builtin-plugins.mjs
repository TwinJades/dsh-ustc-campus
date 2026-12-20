/**
 * Declarative registry for all 10 built-in plugins in `dsh-ustc-campus`.
 * Pure ESM with zero `node:*` imports so both backend Host/MCP/tools and the
 * frontend esbuild bundle can share one authoritative metadata table.
 */

const BASE_BUILTIN_PLUGINS = [
  {
    id: 'agenda',
    name: '日程与本地待办',
    summary: '北京时间周历、.ics 导入、本地待办与便笺、综合日程规划。',
    category: '日程',
    tab: 'agenda',
    tier: 'builtin',
    quickLinks: [],
    hostOps: ['import', 'forget', 'save', 'agenda', 'agenda-local', 'demo-agenda', 'item-find', 'item-mutate'],
    mcpOps: ['calendar-list', 'calendar-edit', 'campus_agenda'],
    nativeTools: ['campus_save_event'],
    skills: [],
    accountSources: []
  },
  {
    id: 'feed',
    name: '校园资讯与推荐',
    summary: '25 个官方及校内公开资讯源、自定义订阅、本地兴趣画像排序。',
    category: '资讯',
    tab: 'feed',
    tier: 'builtin',
    quickLinks: [],
    hostOps: [
      'feed',
      'refresh',
      'feed-feedback',
      'feed-profile',
      'feed-profile-identity',
      'feed-tune',
      'feed-custom-list',
      'feed-custom-add',
      'feed-custom-remove'
    ],
    mcpOps: [
      'feed-query',
      'feed-feedback',
      'feed-profile',
      'feed-tune',
      'feed-custom-list',
      'feed-custom-add',
      'feed-custom-remove'
    ],
    nativeTools: [],
    skills: [],
    accountSources: []
  },
  {
    id: 'academics',
    name: '教务与个人学业',
    summary: '课表同步、成绩与 GPA 查询、培养方案核算、近期考试安排。',
    category: '教务',
    tab: 'services',
    tier: 'builtin',
    quickLinks: [
      { id: 'jw', title: '教务课表', url: 'https://jw.ustc.edu.cn/for-std/course-table', iconKey: 'jw' }
    ],
    hostOps: ['grade-terms', 'grade-read', 'plan-read', 'school-exams'],
    mcpOps: ['school-timetable', 'grade-terms', 'grade-read', 'school-exams'],
    nativeTools: [],
    skills: [],
    accountSources: ['timetable', 'exams']
  },
  {
    id: 'blackboard',
    name: 'Blackboard 课程作业',
    summary: '当前学期课程与作业截止同步、提交状态核对与附件提交。',
    category: '学习',
    tab: 'agenda',
    tier: 'builtin',
    quickLinks: [
      { id: 'bb', title: 'Blackboard', url: 'https://www.bb.ustc.edu.cn/', iconKey: 'bb' }
    ],
    hostOps: ['bb-todo', 'bb-login', 'bb-requests', 'bb-upload', 'bb-decide'],
    mcpOps: ['bb-courses', 'bb-assignments', 'bb-inspect', 'bb-request', 'bb-submit'],
    nativeTools: ['campus_submit_bb_assignment'],
    skills: [],
    accountSources: ['assignments']
  },
  {
    id: 'youth',
    name: '青春科大第二课堂',
    summary: '二课活动检索、五育学时、对话/桌面报名取消与作品提交。',
    category: '活动',
    tab: 'feed',
    tier: 'builtin',
    quickLinks: [
      { id: 'youth', title: '青春科大', url: 'https://young.ustc.edu.cn/login/sc-wisdom-group-learning/', iconKey: 'youth' }
    ],
    hostOps: [
      'youth-detail',
      'youth-list',
      'youth-credits',
      'youth-work-prepare',
      'youth-work-status',
      'youth-work-submit',
      'youth-prepare',
      'youth-status',
      'youth-confirm'
    ],
    mcpOps: [
      'youth-activities',
      'youth-detail',
      'youth-credits',
      'youth-enroll-prepare',
      'youth-cancel-prepare',
      'youth-action-status'
    ],
    nativeTools: ['campus_submit_youth_action', 'campus_submit_youth_work'],
    skills: [],
    accountSources: ['enrolled', 'enrolling']
  },
  {
    id: 'library',
    name: '西区与高新图书馆',
    summary: '学习空间分类、实时占用查询与研讨室预约/取消。',
    category: '场地',
    tab: 'services',
    tier: 'builtin',
    quickLinks: [
      { id: 'west-lib', title: '西区图书馆', url: 'https://ic.lib.ustc.edu.cn/', iconKey: 'westLib' },
      { id: 'hs-lib', title: '高新图书馆', url: 'https://hs.lib.ustc.edu.cn/', iconKey: 'hsLib' }
    ],
    hostOps: [
      'library-space-categories',
      'library-space-availability',
      'library-booking-prepare',
      'library-booking-status',
      'library-booking-reservations',
      'library-booking-unresolved'
    ],
    mcpOps: [
      'library-space-categories',
      'library-space-availability',
      'library-booking-prepare',
      'library-booking-status',
      'library-booking-reservations',
      'hs-library-categories',
      'hs-library-availability',
      'hs-library-reservations',
      'hs-library-booking-prepare',
      'hs-library-cancel-prepare',
      'hs-library-booking-status'
    ],
    nativeTools: ['campus_submit_library_booking', 'campus_submit_hs_library'],
    skills: [],
    accountSources: ['west', 'hs']
  },
  {
    id: 'transit',
    name: '校园班车时刻',
    summary: '各校区及高新/先研院/太湖路班车时刻、节假日年表与换乘建议。',
    category: '生活',
    tab: 'services',
    tier: 'builtin',
    quickLinks: [],
    hostOps: ['campus-shuttle'],
    mcpOps: ['campus-shuttle'],
    nativeTools: [],
    skills: [],
    accountSources: []
  },
  {
    id: 'materials',
    name: '也西书架',
    summary: '检索也西书架公开课程资料索引。',
    category: '学习',
    tab: 'services',
    tier: 'builtin',
    quickLinks: [
      { id: 'materials', title: '也西书架', url: 'https://twinjades.github.io/USTC_Study_Materials_Navigation/', iconKey: 'materials' }
    ],
    hostOps: [],
    mcpOps: [],
    nativeTools: [],
    skills: [],
    accountSources: []
  },
  {
    id: 'reviews',
    name: '评课社区',
    summary: '查询 USTC 评课社区公开课程评分与点评。',
    category: '学习',
    tab: 'services',
    tier: 'builtin',
    quickLinks: [
      { id: 'icourse', title: '评课社区', url: 'https://icourse.club/', iconKey: 'icourse' }
    ],
    hostOps: [],
    mcpOps: ['course_reviews'],
    nativeTools: [],
    skills: [],
    accountSources: []
  },
  {
    id: 'campus-guides',
    name: '校园办事指南与网站导航',
    summary: '校内常用网站直达、学工与教务办事指南知识库（AI 对话自动引用）。',
    category: '服务',
    tab: 'services',
    tier: 'builtin',
    quickLinks: [
      { id: 'wdkd', title: '我的科大', url: 'https://wdkd.feixu.site/', iconKey: 'wdkd' },
      { id: 'xg', title: '学工系统', url: 'https://xg.ustc.edu.cn/', iconKey: 'xg' },
      { id: 'teach', title: '教务指南', url: 'https://www.teach.ustc.edu.cn/service/svc-student/', iconKey: 'teach' }
    ],
    hostOps: [],
    mcpOps: [],
    nativeTools: [],
    skills: ['ustc-guidelines', 'ustc-sites'],
    accountSources: []
  }
];

function freezePlugin(spec) {
  return Object.freeze({
    ...spec,
    quickLinks: Object.freeze(spec.quickLinks.map(link => Object.freeze({ ...link }))),
    hostOps: Object.freeze([...spec.hostOps]),
    mcpOps: Object.freeze([...spec.mcpOps]),
    nativeTools: Object.freeze([...spec.nativeTools]),
    skills: Object.freeze([...spec.skills]),
    accountSources: Object.freeze([...spec.accountSources])
  });
}

export const BUILTIN_PLUGINS = Object.freeze(BASE_BUILTIN_PLUGINS.map(freezePlugin));

export const BUILTIN_PLUGIN_MAP = new Map(BUILTIN_PLUGINS.map(plugin => [plugin.id, plugin]));

export const BUILTIN_PLUGIN_IDS = Object.freeze(BUILTIN_PLUGINS.map(plugin => plugin.id));

const HOST_OP_OWNER = new Map();
const MCP_OP_OWNER = new Map();
const NATIVE_TOOL_OWNER = new Map();
const SKILL_OWNER = new Map();

for (const plugin of BUILTIN_PLUGINS) {
  for (const op of plugin.hostOps) HOST_OP_OWNER.set(op, plugin.id);
  for (const op of plugin.mcpOps) MCP_OP_OWNER.set(op, plugin.id);
  for (const tool of plugin.nativeTools) NATIVE_TOOL_OWNER.set(tool, plugin.id);
  for (const skill of plugin.skills) SKILL_OWNER.set(skill, plugin.id);
}

export function isBuiltinPluginId(id) {
  return typeof id === 'string' && BUILTIN_PLUGIN_MAP.has(id);
}

export function getBuiltinPlugin(id) {
  return typeof id === 'string' ? (BUILTIN_PLUGIN_MAP.get(id) ?? null) : null;
}

export function ownerPluginOfHostOp(op) {
  return typeof op === 'string' ? (HOST_OP_OWNER.get(op) ?? null) : null;
}

export function ownerPluginOfMcpOp(op) {
  return typeof op === 'string' ? (MCP_OP_OWNER.get(op) ?? null) : null;
}

export function ownerPluginOfNativeTool(name) {
  return typeof name === 'string' ? (NATIVE_TOOL_OWNER.get(name) ?? null) : null;
}

export function ownerPluginOfSkill(name) {
  return typeof name === 'string' ? (SKILL_OWNER.get(name) ?? null) : null;
}

export function builtinQuickLinksFor(disabledBuiltins = null) {
  const isDisabled = disabledBuiltins && typeof disabledBuiltins.has === 'function'
    ? (id) => disabledBuiltins.has(id)
    : (() => {
        const disabledSet = new Set(Array.isArray(disabledBuiltins) ? disabledBuiltins : []);
        return (id) => disabledSet.has(id);
      })();
  const links = [];
  for (const plugin of BUILTIN_PLUGINS) {
    if (isDisabled(plugin.id)) continue;
    for (const link of plugin.quickLinks) {
      links.push({ ...link, pluginId: plugin.id });
    }
  }
  return links;
}

export function publicBuiltinSummary(plugin) {
  return {
    id: plugin.id,
    name: plugin.name,
    summary: plugin.summary,
    category: plugin.category,
    tab: plugin.tab,
    tier: plugin.tier
  };
}
