#!/usr/bin/env node
/**
 * Self-contained PR Supplemental Review Analyzer (Node.js >= 20, zero external dependencies).
 * Runs both in GitHub Actions (.github/scripts/ai-pr-review.mjs) and as a shared library for local gh-pr-review CLI.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

export const CATEGORY_META = {
  efficiency: { label: "性能与代码效率", icon: "⚡", short: "效率优化" },
  bug: { label: "逻辑Bug与边界异常", icon: "🐛", short: "潜在Bug" },
  maintainability: { label: "可维护性与工程解耦", icon: "🧩", short: "可维护性" },
  security: { label: "安全风险与敏感信息", icon: "🔒", short: "安全检查" },
};

export const SEVERITY_META = {
  high: { label: "HIGH", icon: "🔴", rank: 3 },
  medium: { label: "MEDIUM", icon: "🟡", rank: 2 },
  low: { label: "LOW", icon: "🟢", rank: 1 },
};

const IGNORED_PATTERNS = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|go\.sum|Cargo\.lock|Podfile\.lock|composer\.lock)$/,
  /(^|\/)(dist|build|out|\.next|\.nuxt|coverage|vendor|node_modules|miniprogram_npm)\//,
  /^\.github\/(scripts\/ai-pr-review\.mjs|workflows\/ai-pr-review\.yml)$/,
  /\.(min\.js|min\.css|bundle\.js|map|snap|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|pdf|zip|gz)$/i,
];

const SOURCE_PRIORITY_EXT = new Set([
  ".ts", ".tsx", ".vue", ".js", ".jsx", ".mjs", ".cjs",
  ".go", ".py", ".rs", ".java", ".kt", ".swift", ".sql",
  ".scss", ".less", ".css", ".yml", ".yaml",
]);

export function shouldIgnoreFile(filename) {
  return IGNORED_PATTERNS.some((re) => re.test(filename));
}

export function getCodeLangFromPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    ".ts": "ts",
    ".tsx": "tsx",
    ".js": "js",
    ".jsx": "jsx",
    ".mjs": "js",
    ".vue": "vue",
    ".go": "go",
    ".py": "python",
    ".rs": "rust",
    ".sql": "sql",
    ".json": "json",
    ".yml": "yaml",
    ".yaml": "yaml",
    ".css": "css",
    ".scss": "scss",
    ".sh": "bash",
  };
  return map[ext] || "";
}

/**
 * Parses a unified diff patch into exact RIGHT-side valid line numbers, hunk maps, and LLM-friendly annotated diff text.
 */
export function parsePatchHunks(patch) {
  if (!patch || typeof patch !== "string") {
    return {
      hunks: [],
      validRightLines: [],
      addedRightLines: [],
      lineToHunk: {},
      rightLineContent: {},
      annotatedPatch: "",
    };
  }

  const lines = patch.split("\n");
  const hunks = [];
  const validRightSet = new Set();
  const addedRightSet = new Set();
  const lineToHunk = {};
  const rightLineContent = {};
  const annotatedLines = [];

  let currentHunk = null;
  let hunkIndex = -1;
  let oldLine = 0;
  let newLine = 0;

  for (const rawLine of lines) {
    const hunkMatch = rawLine.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/);
    if (hunkMatch) {
      hunkIndex += 1;
      oldLine = Number.parseInt(hunkMatch[1], 10);
      newLine = Number.parseInt(hunkMatch[3], 10);
      currentHunk = {
        index: hunkIndex,
        header: rawLine,
        newStart: newLine,
        lines: [],
      };
      hunks.push(currentHunk);
      annotatedLines.push(rawLine);
      continue;
    }

    if (!currentHunk) continue;
    if (rawLine.startsWith("\\ No newline at end of file")) continue;

    if (rawLine.startsWith("+")) {
      const content = rawLine.slice(1);
      validRightSet.add(newLine);
      addedRightSet.add(newLine);
      lineToHunk[newLine] = hunkIndex;
      rightLineContent[newLine] = content;
      currentHunk.lines.push({ type: "add", newLine, content, hunkIndex });
      annotatedLines.push(`L${String(newLine).padEnd(5, " ")} + | +${content}`);
      newLine += 1;
    } else if (rawLine.startsWith("-")) {
      const content = rawLine.slice(1);
      currentHunk.lines.push({ type: "del", oldLine, content, hunkIndex });
      annotatedLines.push(`DEL     | -${content}`);
      oldLine += 1;
    } else {
      const content = rawLine.startsWith(" ") ? rawLine.slice(1) : rawLine;
      validRightSet.add(newLine);
      lineToHunk[newLine] = hunkIndex;
      rightLineContent[newLine] = content;
      currentHunk.lines.push({ type: "context", oldLine, newLine, content, hunkIndex });
      annotatedLines.push(`L${String(newLine).padEnd(5, " ")}   |  ${content}`);
      oldLine += 1;
      newLine += 1;
    }
  }

  return {
    hunks,
    validRightLines: Array.from(validRightSet).sort((a, b) => a - b),
    addedRightLines: Array.from(addedRightSet).sort((a, b) => a - b),
    lineToHunk,
    rightLineContent,
    annotatedPatch: annotatedLines.join("\n"),
  };
}

function stripQuotedLiterals(codeLine) {
  return codeLine
    .replace(/`(?:\\.|[^`\\])*`/g, '""')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/\/\/.*$/, "");
}

/**
 * High-precision static & code-efficiency precheck on newly added lines (+ hunk context).
 */
export function runStaticPrecheck(parsedFiles) {
  const findings = [];
  const ruleCountsPerFile = new Map();

  const canEmit = (filePath, ruleId, limit = 2) => {
    const key = `${filePath}::${ruleId}`;
    const count = ruleCountsPerFile.get(key) || 0;
    if (count >= limit) return false;
    ruleCountsPerFile.set(key, count + 1);
    return true;
  };

  for (const file of parsedFiles) {
    const p = file.path;
    const ext = path.extname(p).toLowerCase();
    const isJsTsVue = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".vue"].includes(ext);
    const isGo = ext === ".go";
    const isTestOrTool =
      /\.(test|spec)\.[jt]sx?$/i.test(p) ||
      /_test\.go$/i.test(p) ||
      /(^|\/)(scripts?|bin|tools?|\.github|__tests__|mock|mocks)\//i.test(p);

    for (const hunk of file.parsed.hunks) {
      const hunkLines = hunk.lines;
      for (let i = 0; i < hunkLines.length; i += 1) {
        const entry = hunkLines[i];
        if (entry.type !== "add") continue;
        const lineText = entry.content;
        const trimmed = lineText.trim();
        if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("#")) {
          continue;
        }
        const codeOnly = stripQuotedLiterals(lineText);

        // Surrounding window inside same hunk (previous 6 non-deleted lines)
        const prevContext = [];
        for (let j = Math.max(0, i - 8); j < i; j += 1) {
          if (hunkLines[j].type !== "del") prevContext.push(hunkLines[j].content);
        }
        const windowBefore = prevContext.join("\n");

        // 1. JS/TS/Vue Efficiency & Bug checks
        if (isJsTsVue) {
          // BUG/EFF: .forEach(async (...) => ...)
          if (/\.forEach\s*\(\s*async\b/.test(lineText) && canEmit(p, "BUG_FOREACH_ASYNC")) {
            findings.push({
              rule_id: "BUG001",
              category: "bug",
              severity: "high",
              path: p,
              line: entry.newLine,
              title: "`forEach` 中使用 `async` 回调无法等待异步完成",
              body: "`Array.prototype.forEach` 不会 `await` 异步回调返回的 Promise，会导致并发失控、异常无法被外层 `try/catch` 捕获以及后续逻辑提前执行。若需并发执行请改用 `await Promise.all(list.map(async ...))`，若需保序执行请改用 `for (const item of list)`。",
              source: "static",
            });
          }

          // EFF: Serial await inside for/while loop
          if (
            /\bawait\s+/.test(lineText) &&
            /\b(for|while)\s*\(/.test(windowBefore) &&
            !/for\s+await\s*\(/.test(windowBefore) &&
            canEmit(p, "EFF_SERIAL_AWAIT", 2)
          ) {
            findings.push({
              rule_id: "EFF001",
              category: "efficiency",
              severity: "high",
              path: p,
              line: entry.newLine,
              title: "循环内串行 `await` 可能造成 N+1 阻塞延迟",
              body: "检测到在循环体内逐次 `await` 异步调用。若每次迭代之间无严格前后依赖，串行等待会将总耗时放大为 N 倍。建议改用 `Promise.all` / `Promise.allSettled`（或分批并发池）并行处理以显著提升执行效率。",
              source: "static",
            });
          }

          // EFF: JSON.parse(JSON.stringify(...))
          const jsonCloneMatch = codeOnly.match(/JSON\.parse\(\s*JSON\.stringify\(/);
          if (jsonCloneMatch && canEmit(p, "EFF_JSON_CLONE")) {
            const suggestedLine = lineText.replace(
              /JSON\.parse\(\s*JSON\.stringify\(([^)]+)\)\s*\)/,
              "structuredClone($1)"
            );
            findings.push({
              rule_id: "EFF002",
              category: "efficiency",
              severity: "medium",
              path: p,
              line: entry.newLine,
              title: "`JSON.parse(JSON.stringify(...))` 深拷贝开销高且易丢失类型",
              body: "使用 JSON 序列化实现深拷贝在大数据对象上会产生显著的主线程 CPU 与 GC 开销，且会丢失 `Date`、`Map`、`Set`、`undefined` 并对循环引用抛错。现代运行时及浏览器建议优先使用原生 `structuredClone`（或按需浅拷贝）。",
              suggestion: suggestedLine !== lineText ? suggestedLine : undefined,
              source: "static",
            });
          }

          // EFF: O(n^2) spread inside .reduce
          if (
            (/\.reduce\s*\(/.test(windowBefore) || /\.reduce\s*\(/.test(lineText)) &&
            /=>\s*\(\s*\{\s*\.\.\.\w+/.test(lineText) &&
            canEmit(p, "EFF_REDUCE_SPREAD")
          ) {
            findings.push({
              rule_id: "EFF003",
              category: "efficiency",
              severity: "medium",
              path: p,
              line: entry.newLine,
              title: "`reduce` 迭代中每次展开累加对象（`{ ...acc }`）会产生 O(n²) 分配开销",
              body: "在 `reduce` 回调中每次创建新对象并复制全部既有属性，当数组长度增长时会导致 O(n²) 的内存拷贝与 GC 压力。建议直接在 `reduce` 内部原地写入累加对象 `acc[key] = val; return acc;`，或使用 `Object.fromEntries` / `Map`。",
              source: "static",
            });
          }

          // EFF: Nested O(n^2) array lookup (.find/.includes/.findIndex on dynamic variable inside loop/.map/.filter)
          if (
            /\b[A-Za-z_$][\w$]*\.(find|findIndex|includes|indexOf)\s*\(/.test(codeOnly) &&
            /(\.(map|filter|forEach|flatMap)\s*\(|\bfor\s*\()/.test(windowBefore) &&
            canEmit(p, "EFF_NESTED_LOOKUP", 2)
          ) {
            findings.push({
              rule_id: "EFF004",
              category: "efficiency",
              severity: "medium",
              path: p,
              line: entry.newLine,
              title: "外层遍历内嵌套线性查找（`.find`/`.includes`）存在 O(n×m) 复杂度瓶颈",
              body: "在外层循环或数组高阶遍历中重复调用线性查找方法，数据量增大时容易引发明显卡顿。建议在循环外预先构建 `Map` 或 `Set` 索引，将单次查找降为 O(1)。",
              source: "static",
            });
          }

          // EFF: Heavy non-tree-shakeable imports
          if (/^\s*import\s+(\*\s+as\s+\w+|\w+)\s+from\s+['"](lodash|moment)['"]/.test(lineText) && canEmit(p, "EFF_HEAVY_IMPORT")) {
            findings.push({
              rule_id: "EFF005",
              category: "efficiency",
              severity: "medium",
              path: p,
              line: entry.newLine,
              title: "全量引入重型依赖（`lodash` / `moment`）会显著增加打包体积",
              body: "直接整包默认导入会阻止构建工具完成 Tree-shaking，影响首屏加载与小程序主包体积预算。建议改用按需子路径导入（如 `lodash-es/debounce`）或轻量替代库（如 `dayjs`）。",
              source: "static",
            });
          }

          // EFF: Taro / MiniProgram setData or sync storage inside loops
          if (
            /\b(setData|setStorageSync|getStorageSync)\s*\(/.test(lineText) &&
            /(\.(forEach|map)\s*\(|\b(for|while)\s*\()/.test(windowBefore) &&
            canEmit(p, "EFF_MINIPROGRAM_BRIDGE")
          ) {
            findings.push({
              rule_id: "EFF006",
              category: "efficiency",
              severity: "high",
              path: p,
              line: entry.newLine,
              title: "循环内高频调用跨线程/同步存储 API（`setData` / `*StorageSync`）导致渲染阻塞",
              body: "在小程序/Taro 环境中，`setData` 与同步 Storage 调用涉及逻辑层与渲染层/原生桥通信，在循环中频繁触发会严重拖慢帧率。建议先在内存中聚合数据，循环结束后一次性合并提交或改用异步批量接口。",
              source: "static",
            });
          }

          // BUG: Empty catch block
          if (
            (/\.catch\(\s*\([^)]*\)\s*=>\s*\{\s*\}\s*\)/.test(lineText) ||
              /catch\s*(\([^)]*\))?\s*\{\s*\}/.test(lineText)) &&
            canEmit(p, "BUG_EMPTY_CATCH")
          ) {
            findings.push({
              rule_id: "BUG002",
              category: "bug",
              severity: "high",
              path: p,
              line: entry.newLine,
              title: "空 `catch` 块静默吞掉异常，故障时难以排查且可能导致状态不一致",
              body: "捕获异常后未做任何日志记录、降级兜底或错误透传，线上发生网络/运行时异常时将静默失效。如确属预期忽略场景，请至少补充明确注释或上报轻量遥测日志。",
              source: "static",
            });
          }

          // BUG: debugger leftover
          if (/^\s*debugger\s*;?\s*$/.test(lineText) && canEmit(p, "BUG_DEBUGGER")) {
            findings.push({
              rule_id: "BUG003",
              category: "bug",
              severity: "high",
              path: p,
              line: entry.newLine,
              title: "代码中残留 `debugger` 断点语句",
              body: "合入主干后若用户在开启开发者工具时访问，页面执行将被强制挂起。请移除该断点语句。",
              suggestion: "",
              source: "static",
            });
          }

          // SEC: XSS / code execution sinks
          if (
            (/\.(innerHTML|outerHTML)\s*=/.test(codeOnly) ||
              /\bdangerouslySetInnerHTML\b/.test(codeOnly) ||
              /\bv-html\s*=/.test(lineText) ||
              /\b(eval|new\s+Function)\s*\(/.test(codeOnly)) &&
            canEmit(p, "SEC_XSS_EVAL")
          ) {
            findings.push({
              rule_id: "SEC002",
              category: "security",
              severity: "high",
              path: p,
              line: entry.newLine,
              title: "动态 HTML 注入或动态代码执行存在 XSS / 代码注入风险",
              body: "检测到直接写入 `innerHTML` / `v-html` / `dangerouslySetInnerHTML` 或调用 `eval` / `Function`。请确认输入源已通过严格白名单消毒（如 DOMPurify），或改用安全的纯文本绑定与结构化节点渲染。",
              source: "static",
            });
          }

          // MNT: Leftover console.log / console.debug in non-test/non-CLI source
          if (!isTestOrTool && /\bconsole\.(log|debug)\s*\(/.test(codeOnly) && canEmit(p, "MNT_CONSOLE", 1)) {
            findings.push({
              rule_id: "MNT001",
              category: "maintainability",
              severity: "low",
              path: p,
              line: entry.newLine,
              title: "业务代码中新增了 `console.log` / `console.debug` 调试输出",
              body: "高频执行路径中的控制台打印既可能暴露内部业务结构，也会在移动端/小程序环境中带来序列化性能损耗。建议移除临时日志或接入受环境变量控制的分级 Logger。",
              source: "static",
            });
          }
        }

        // 2. Go Efficiency & Resource checks
        if (isGo) {
          if (/\bdefer\s+/.test(lineText) && /\bfor\b/.test(windowBefore) && canEmit(p, "EFF_GO_LOOP_DEFER")) {
            findings.push({
              rule_id: "EFF007",
              category: "efficiency",
              severity: "high",
              path: p,
              line: entry.newLine,
              title: "Go `for` 循环内部使用 `defer` 会导致资源延迟到外层函数返回才释放",
              body: "Go 的 `defer` 绑定在当前函数栈帧而非代码块作用域。在循环中持续注册 `defer`（如关闭连接、文件句柄或释放锁）会导致内存/句柄在循环期间持续累积甚至泄漏。建议将循环体抽为独立辅助函数或在每次迭代末尾显式释放。",
              source: "static",
            });
          }

          if (
            /\b(Query|Exec|QueryRow)(Context)?\s*\([^)]*fmt\.Sprintf\s*\(/.test(lineText) &&
            canEmit(p, "SEC_GO_SQL")
          ) {
            findings.push({
              rule_id: "SEC003",
              category: "security",
              severity: "high",
              path: p,
              line: entry.newLine,
              title: "SQL 查询使用 `fmt.Sprintf` 动态拼接字符串，存在 SQL 注入风险",
              body: "请改用参数化占位符（如 `?` 或 `$1`）传递外部输入参数，同时也能让数据库复用预编译执行计划。",
              source: "static",
            });
          }
        }

        // 3. Universal Security check: Hardcoded credentials/tokens
        if (!isTestOrTool) {
          const secretRegex =
            /\b(ghp_[A-Za-z0-9]{24,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9]{24,}|AKIA[0-9A-Z]{16})\b/;
          const kvSecretRegex =
            /\b(api[_-]?key|secret[_-]?key|access[_-]?token|private[_-]?key|password|passwd)\s*[:=]\s*['"](?!(?:your[_-]|example|placeholder|mock|test|dummy|xxx|\$\{|<))[A-Za-z0-9/+_=.-]{14,}['"]/i;
          if ((secretRegex.test(lineText) || kvSecretRegex.test(lineText)) && canEmit(p, "SEC_HARDCODED_SECRET")) {
            findings.push({
              rule_id: "SEC001",
              category: "security",
              severity: "high",
              path: p,
              line: entry.newLine,
              title: "疑似硬编码密钥、Token 或敏感凭证",
              body: "在源码中直接写入密钥或凭证一旦推送至远端 Git 历史即存在泄露风险（即使后续删除仍保留在 commit 记录中）。请迁移至环境变量 / GitHub Secrets，并在确认真实密钥泄露时及时轮换失效。",
              source: "static",
            });
          }
        }
      }
    }
  }

  return findings;
}

/**
 * Selects and budgets annotated diffs for LLM prompt input (prioritizing real source files).
 */
export function buildPromptDiffContext(parsedFiles, maxChars = 30000) {
  const sorted = [...parsedFiles].sort((a, b) => {
    const aPri = SOURCE_PRIORITY_EXT.has(path.extname(a.path).toLowerCase()) ? 0 : 1;
    const bPri = SOURCE_PRIORITY_EXT.has(path.extname(b.path).toLowerCase()) ? 0 : 1;
    if (aPri !== bPri) return aPri - bPri;
    return a.parsed.annotatedPatch.length - b.parsed.annotatedPatch.length;
  });

  const blocks = [];
  let usedChars = 0;
  let truncatedFiles = 0;

  for (const file of sorted) {
    if (!file.parsed.annotatedPatch) continue;
    const header = `=== FILE: ${file.path} (status: ${file.status}, +${file.additions}/-${file.deletions}) ===\n`;
    const body = file.parsed.annotatedPatch;
    if (usedChars + header.length + body.length <= maxChars) {
      blocks.push(header + body);
      usedChars += header.length + body.length;
    } else {
      const remaining = maxChars - usedChars - header.length - 120;
      if (remaining > 800) {
        blocks.push(`${header}${body.slice(0, remaining)}\n... [该文件剩余 Diff 因长度预算截断]`);
        usedChars = maxChars;
      }
      truncatedFiles += 1;
    }
  }

  return {
    diffText: blocks.join("\n\n"),
    includedFilesCount: blocks.length,
    truncatedFilesCount: truncatedFiles,
  };
}

export function buildAiReviewPrompt(prMeta, parsedFiles, existingStaticFindings = []) {
  const { diffText } = buildPromptDiffContext(parsedFiles);
  const existingBrief =
    existingStaticFindings.length > 0
      ? existingStaticFindings.map((f) => `- ${f.path}:${f.line} [${f.category}] ${f.title}`).join("\n")
      : "（暂无）";

  const systemPrompt = `你是一位资深首席工程师（精通 TypeScript/JavaScript、Vue/React、Taro 小程序、Node.js/Cloudflare Workers 以及 Go 高并发服务），负责对 GitHub Pull Request 进行高信噪比的深度补充 Code Review，核心目标是【提高代码执行效率与工程质量】。

请严格围绕以下 4 个维度审查变更（以“性能与代码效率”为第一优先级）：
1. efficiency（性能与代码效率）：算法与数据结构复杂度（O(n²) 查找/拷贝）、串行 IO/网络请求可并发化、重复计算/重渲染、Taro/小程序高频 setData 或包体积膨胀、内存/定时器/连接未释放、Go 切片容量预分配/锁粒度/goroutine 泄漏、更精简高效的现代语法重构。
2. bug（逻辑 Bug 与边界异常）：空值/越界/异步竞态、未处理的 Promise/error、状态不同步、边界条件遗漏、类型隐式转换隐患。
3. maintainability（可维护性与解耦）：职责耦合过重、明显重复逻辑抽取、过深嵌套简化、契约与命名清晰度。
4. security（安全漏洞与敏感信息）：硬编码密钥/Token、注入风险（XSS/SQL/命令注入）、鉴权越权、敏感日志泄露。

【极其重要的输出铁律】：
- 只报告有明确实际价值、具体可落地的问题（最多精选最关键的 8 条，宁缺毋滥；不要挑剔纯缩进格式或无意义的吹毛求疵；如果代码质量很高无明显问题，findings 返回空数组 []）。
- 避免与以下已检出的静态规则重复：\n${existingBrief}
- 每条 Diff 行首已标注精确的新文件行号，格式如 \`L142  + | +  const x = ...\` 或 \`L140    |   context\`（\`DEL\` 表示已删除旧行，不可挂载右侧行级评论）。
- \`line\` 必须严格填写问题所在的 \`L<数字>\` 整数行号（不可填 \`DEL\` 行）；若涉及连续多行替换，可额外填同一个 \`@@\` 块内的起始行 \`start_line\`（满足 \`start_line < line\`）。
- 若能给出【可直接原位替换 \`line\`（或 \`start_line..line\`）】的精确修复代码，请填入 \`suggestion\` 字段（必须保留目标行原有的前导空格缩进，不要包裹 \`\`\` 代码块符号！）；若修复跨越非连续区域，请将示例代码放入 \`example_code\` 字段，\`suggestion\` 留空。
- 必须只输出合法的 JSON 对象，不要输出任何 Markdown 代码块包裹或额外解释文字！

JSON Schema:
{
  "summary": "2~4 句话总结本次 PR 的核心变更质量、性能/效率亮点与最关键的优化方向（中文）",
  "efficiency_score": 85,
  "findings": [
    {
      "category": "efficiency | bug | maintainability | security",
      "severity": "high | medium | low",
      "path": "精确文件路径",
      "start_line": null,
      "line": 142,
      "title": "简明扼要的一句话问题标题（中文）",
      "body": "清晰说明问题原因、对性能/正确性的具体影响及优化思路（中文）",
      "suggestion": "可选：可直接原位替换目标行的精确代码（保留缩进，不含反引号）",
      "example_code": "可选：当不适合直接单处替换时提供的参考优化代码片段（不含反引号）"
    }
  ]
}`;

  const userPrompt = `请审查以下 GitHub Pull Request：
- 仓库：${prMeta.repo}
- PR #${prMeta.number}：${prMeta.title}
- 分支：${prMeta.head_ref} -> ${prMeta.base_ref}
- PR 描述：
${(prMeta.body || "（无描述）").slice(0, 2000)}

=== 带精确行号标注的变更 Diff ===
${diffText}`;

  return { systemPrompt, userPrompt };
}

export function parseAiJsonResponse(rawText) {
  if (!rawText || typeof rawText !== "string") return null;
  let cleaned = rawText
    .replace(/\r\n/g, "\n")
    // Strip diagnostic lines such as [claude-code:...] {...}
    .replace(/^\[claude-code:[^\n]*$/gm, "")
    // Strip <think>...</think> reasoning blocks if returned by reasoning models
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();

  // Strip ```json ... ``` fences if present
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  try {
    return JSON.parse(cleaned);
  } catch {
    // Scan every '{' position and try parsing to the matching/last '}' preferring objects with 'findings' or 'summary'
    const bracePositions = [];
    for (let i = 0; i < cleaned.length; i += 1) {
      if (cleaned[i] === "{") bracePositions.push(i);
    }
    const lastBrace = cleaned.lastIndexOf("}");
    let fallbackObj = null;
    for (const pos of bracePositions) {
      if (lastBrace <= pos) break;
      const candidate = cleaned.slice(pos, lastBrace + 1);
      try {
        const obj = JSON.parse(candidate);
        if (obj && typeof obj === "object") {
          if (Array.isArray(obj.findings) || typeof obj.summary === "string") {
            return obj;
          }
          fallbackObj = obj;
        }
      } catch {
        // try next '{'
      }
    }
    return fallbackObj;
  }
}

function stripAccidentalFences(code) {
  if (typeof code !== "string") return "";
  const trimmed = code.replace(/\r\n/g, "\n");
  const m = trimmed.match(/^```[^\n]*\n([\s\S]*?)\n?```$/);
  return m ? m[1] : trimmed.replace(/\n$/, "");
}

/**
 * Validates every finding against GitHub's strict PR Review diff line constraints so HTTP 422 never happens.
 */
export function validateAndNormalizeFindings(rawFindings, fileMap) {
  if (!Array.isArray(rawFindings)) return [];
  const normalized = [];

  for (const item of rawFindings) {
    if (!item || typeof item !== "object") continue;
    let rawPath = String(item.path || "").trim().replace(/^(\.\/|b\/|a\/)/, "");
    let fileEntry = fileMap.get(rawPath);

    if (!fileEntry && rawPath) {
      for (const [k, v] of fileMap.entries()) {
        if (k.endsWith(`/${rawPath}`) || rawPath.endsWith(`/${k}`)) {
          rawPath = k;
          fileEntry = v;
          break;
        }
      }
    }

    const category = CATEGORY_META[item.category] ? item.category : "maintainability";
    const severity = SEVERITY_META[item.severity] ? item.severity : "medium";
    const body = String(item.body || item.message || item.description || "").trim();
    const title = String(item.title || (body ? body.slice(0, 48) : "代码优化建议")).trim();
    if (!body && !title) continue;

    let suggestion = item.suggestion !== undefined && item.suggestion !== null
      ? stripAccidentalFences(String(item.suggestion))
      : undefined;
    let exampleCode = item.example_code
      ? stripAccidentalFences(String(item.example_code))
      : undefined;

    let targetLine = Number.parseInt(String(item.line || 0), 10);
    let startLine = item.start_line ? Number.parseInt(String(item.start_line), 10) : null;
    let inlineEligible = false;
    let canCommitSuggestion = false;

    if (fileEntry && fileEntry.parsed.validRightLines.length > 0) {
      const validSet = new Set(fileEntry.parsed.validRightLines);
      const addedSet = new Set(fileEntry.parsed.addedRightLines);
      const lineToHunk = fileEntry.parsed.lineToHunk;

      if (validSet.has(targetLine)) {
        inlineEligible = true;
        canCommitSuggestion = suggestion !== undefined;
      } else if (targetLine > 0) {
        // Snap within +-3 lines if LLM was slightly off, demoting suggestion to exampleCode for safety
        let snapped = null;
        for (const delta of [1, -1, 2, -2, 3, -3]) {
          if (addedSet.has(targetLine + delta)) {
            snapped = targetLine + delta;
            break;
          }
        }
        if (!snapped) {
          for (const delta of [1, -1, 2, -2, 3, -3]) {
            if (validSet.has(targetLine + delta)) {
              snapped = targetLine + delta;
              break;
            }
          }
        }
        if (snapped !== null) {
          targetLine = snapped;
          inlineEligible = true;
          if (suggestion) {
            exampleCode = exampleCode || suggestion;
            suggestion = undefined;
          }
          startLine = null;
        }
      }

      // Validate multi-line start_line is strictly in the exact same diff hunk
      if (inlineEligible && startLine !== null) {
        if (
          !(startLine > 0 && startLine < targetLine && validSet.has(startLine)) ||
          lineToHunk[startLine] !== lineToHunk[targetLine]
        ) {
          startLine = null;
          if (suggestion && suggestion.includes("\n")) {
            exampleCode = exampleCode || suggestion;
            suggestion = undefined;
            canCommitSuggestion = false;
          }
        }
      }

      // Preserve leading indentation safety check for single-line non-empty suggestions
      if (
        inlineEligible &&
        canCommitSuggestion &&
        suggestion &&
        !startLine &&
        !suggestion.includes("\n")
      ) {
        const origLine = fileEntry.parsed.rightLineContent[targetLine] ?? "";
        const origIndent = (origLine.match(/^(\s*)/) || ["", ""])[1];
        const sugIndent = (suggestion.match(/^(\s*)/) || ["", ""])[1];
        if (origIndent.length >= 2 && sugIndent.length === 0) {
          suggestion = origIndent + suggestion;
        }
      }
    } else {
      if (suggestion) {
        exampleCode = exampleCode || suggestion;
        suggestion = undefined;
      }
      startLine = null;
    }

    const fingerprint = crypto
      .createHash("sha1")
      .update(`${rawPath}:${targetLine}:${category}:${title.slice(0, 40)}`)
      .digest("hex")
      .slice(0, 12);

    normalized.push({
      fingerprint,
      rule_id: item.rule_id || null,
      category,
      severity,
      path: rawPath || "(全局)",
      start_line: inlineEligible && startLine ? startLine : null,
      line: targetLine > 0 ? targetLine : null,
      inline_eligible: inlineEligible,
      can_commit_suggestion: Boolean(inlineEligible && canCommitSuggestion && suggestion !== undefined),
      title,
      body,
      suggestion,
      example_code: exampleCode,
      source: item.source || "ai",
    });
  }

  return normalized;
}

export function mergeAndRankFindings(findings) {
  const seenKey = new Set();
  const deduped = [];

  // Prefer AI findings over static findings on the exact same path+line+category when deduplicating
  const prioritizedInput = [...findings].sort((a, b) => {
    const aIsAi = a.source !== "static" ? 0 : 1;
    const bIsAi = b.source !== "static" ? 0 : 1;
    return aIsAi - bIsAi;
  });

  for (const f of prioritizedInput) {
    const locKey = `${f.path}:${f.line || 0}:${f.category}`;
    if (seenKey.has(f.fingerprint) || (f.line && seenKey.has(locKey))) continue;
    seenKey.add(f.fingerprint);
    if (f.line) seenKey.add(locKey);
    deduped.push(f);
  }

  const categoryPriority = { efficiency: 4, security: 3, bug: 3, maintainability: 1 };
  deduped.sort((a, b) => {
    const sevDiff = (SEVERITY_META[b.severity]?.rank || 0) - (SEVERITY_META[a.severity]?.rank || 0);
    if (sevDiff !== 0) return sevDiff;
    const catDiff = (categoryPriority[b.category] || 0) - (categoryPriority[a.category] || 0);
    if (catDiff !== 0) return catDiff;
    return `${a.path}:${a.line || 0}`.localeCompare(`${b.path}:${b.line || 0}`);
  });

  return deduped.map((item, idx) => ({
    ...item,
    index: idx + 1,
    id: `R-${String(idx + 1).padStart(2, "0")}`,
  }));
}

/**
 * Optional Cloud LLM Call (OpenAI-compatible / Gemini / Anthropic) when repository secrets are configured.
 */
async function callCloudAiIfConfigured(prMeta, parsedFiles, staticFindings, cloudConfig = {}) {
  const openaiKey = cloudConfig.openaiApiKey || process.env.AI_REVIEW_API_KEY || "";
  const openaiBase = (
    cloudConfig.openaiBaseUrl ||
    process.env.AI_REVIEW_BASE_URL ||
    "https://api.openai.com/v1"
  ).replace(/\/+$/, "");
  const openaiModel = cloudConfig.openaiModel || process.env.AI_REVIEW_MODEL || "gpt-4.1";
  const geminiKey = cloudConfig.geminiApiKey || process.env.GEMINI_API_KEY || "";
  const anthropicKey = cloudConfig.anthropicApiKey || process.env.ANTHROPIC_API_KEY || "";

  if (!openaiKey && !geminiKey && !anthropicKey) {
    return {
      aiEnriched: false,
      engine: "zero-key-precheck",
      summary:
        "已完成云端精确行号解析与静态效率/质量预审。当前仓库运行于免云端 Key 双模模式，在本地执行 `gh-pr-review preview` 时将自动联动本机 AI 补充深度语义审查并供你确认后一键发布。",
      efficiencyScore: null,
      rawFindings: [],
    };
  }

  const { systemPrompt, userPrompt } = buildAiReviewPrompt(prMeta, parsedFiles, staticFindings);

  try {
    if (openaiKey) {
      const resp = await fetch(`${openaiBase}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${openaiKey}`,
        },
        body: JSON.stringify({
          model: openaiModel,
          temperature: 0.2,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
      });
      if (!resp.ok) throw new Error(`OpenAI-compatible API HTTP ${resp.status}`);
      const data = await resp.json();
      const content = data?.choices?.[0]?.message?.content || "";
      const parsed = parseAiJsonResponse(content);
      if (parsed) {
        return {
          aiEnriched: true,
          engine: `cloud-openai-compatible (${openaiModel})`,
          summary: parsed.summary || "",
          efficiencyScore: typeof parsed.efficiency_score === "number" ? parsed.efficiency_score : null,
          rawFindings: (parsed.findings || []).map((f) => ({ ...f, source: "cloud-ai" })),
        };
      }
    } else if (geminiKey) {
      const geminiModel = process.env.AI_REVIEW_MODEL || "gemini-2.5-flash";
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent?key=${encodeURIComponent(geminiKey)}`;
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: "application/json",
          },
        }),
      });
      if (!resp.ok) throw new Error(`Gemini API HTTP ${resp.status}`);
      const data = await resp.json();
      const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
      const parsed = parseAiJsonResponse(text);
      if (parsed) {
        return {
          aiEnriched: true,
          engine: `cloud-gemini (${geminiModel})`,
          summary: parsed.summary || "",
          efficiencyScore: typeof parsed.efficiency_score === "number" ? parsed.efficiency_score : null,
          rawFindings: (parsed.findings || []).map((f) => ({ ...f, source: "cloud-ai" })),
        };
      }
    } else if (anthropicKey) {
      const claudeModel = process.env.AI_REVIEW_MODEL || "claude-sonnet-4-5";
      const resp = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": anthropicKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: claudeModel,
          max_tokens: 4096,
          temperature: 0.2,
          system: systemPrompt,
          messages: [{ role: "user", content: userPrompt }],
        }),
      });
      if (!resp.ok) throw new Error(`Anthropic API HTTP ${resp.status}`);
      const data = await resp.json();
      const text = data?.content?.map((c) => c.text || "").join("") || "";
      const parsed = parseAiJsonResponse(text);
      if (parsed) {
        return {
          aiEnriched: true,
          engine: `cloud-anthropic (${claudeModel})`,
          summary: parsed.summary || "",
          efficiencyScore: typeof parsed.efficiency_score === "number" ? parsed.efficiency_score : null,
          rawFindings: (parsed.findings || []).map((f) => ({ ...f, source: "cloud-ai" })),
        };
      }
    }
  } catch (err) {
    console.warn(`[WARN] Cloud AI call skipped due to error: ${err.message}`);
  }

  return {
    aiEnriched: false,
    engine: "zero-key-precheck (cloud-ai-fallback)",
    summary: "云端模型调用未生效，已保留精确 Diff 产物与静态效率预审结果，本地 `gh-pr-review` 拉取时可自动由本机 AI 补齐深度审查。",
    efficiencyScore: null,
    rawFindings: [],
  };
}

export async function analyzePullRequestData({ repoFullName, prMeta, rawFiles, cloudAiConfig }) {
  const parsedFiles = [];
  const skippedFiles = [];
  const fileMap = new Map();

  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const f of rawFiles) {
    totalAdditions += f.additions || 0;
    totalDeletions += f.deletions || 0;
    if (f.status === "removed" || !f.patch || shouldIgnoreFile(f.filename)) {
      skippedFiles.push({
        path: f.filename,
        status: f.status,
        reason: f.status === "removed" ? "deleted" : !f.patch ? "binary_or_large" : "ignored_pattern",
      });
      continue;
    }
    const parsed = parsePatchHunks(f.patch);
    const entry = {
      path: f.filename,
      status: f.status,
      additions: f.additions || 0,
      deletions: f.deletions || 0,
      patch: f.patch,
      parsed,
    };
    parsedFiles.push(entry);
    fileMap.set(f.filename, entry);
  }

  const rawStatic = runStaticPrecheck(parsedFiles);
  const validatedStatic = validateAndNormalizeFindings(rawStatic, fileMap);

  const aiResult =
    parsedFiles.length > 0
      ? await callCloudAiIfConfigured(
          { ...prMeta, repo: repoFullName },
          parsedFiles,
          validatedStatic,
          cloudAiConfig
        )
      : {
          aiEnriched: true,
          engine: "no-reviewable-diff",
          summary: "本次 PR 仅包含锁文件、资源文件或删除变更，无需要审查的源码 Diff。",
          efficiencyScore: 100,
          rawFindings: [],
        };

  const validatedAi = validateAndNormalizeFindings(aiResult.rawFindings, fileMap);
  const mergedFindings = mergeAndRankFindings([...validatedAi, ...validatedStatic]);

  const countsBySeverity = { high: 0, medium: 0, low: 0 };
  const countsByCategory = { efficiency: 0, bug: 0, maintainability: 0, security: 0 };
  for (const item of mergedFindings) {
    countsBySeverity[item.severity] = (countsBySeverity[item.severity] || 0) + 1;
    countsByCategory[item.category] = (countsByCategory[item.category] || 0) + 1;
  }

  return {
    schema_version: "1.0.0",
    generated_at: new Date().toISOString(),
    repo: repoFullName,
    pr: {
      number: prMeta.number,
      title: prMeta.title,
      html_url: prMeta.html_url,
      author: prMeta.author,
      base_ref: prMeta.base_ref,
      head_ref: prMeta.head_ref,
      head_sha: prMeta.head_sha,
      body: prMeta.body || "",
    },
    stats: {
      total_files: rawFiles.length,
      reviewed_files: parsedFiles.length,
      skipped_files: skippedFiles.length,
      additions: totalAdditions,
      deletions: totalDeletions,
      counts_by_severity: countsBySeverity,
      counts_by_category: countsByCategory,
    },
    ai_enriched: aiResult.aiEnriched,
    engine: aiResult.engine,
    efficiency_score: aiResult.efficiencyScore,
    summary: aiResult.summary,
    findings: mergedFindings,
    files: parsedFiles.map((f) => ({
      path: f.path,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      valid_right_lines: f.parsed.validRightLines,
      added_right_lines: f.parsed.addedRightLines,
      line_to_hunk: f.parsed.lineToHunk,
      right_line_content: f.parsed.rightLineContent,
      annotated_patch: f.parsed.annotatedPatch,
    })),
    skipped_files: skippedFiles,
  };
}

export function renderMarkdownReport(report) {
  const { pr, stats, findings } = report;
  const sev = stats.counts_by_severity;
  const cat = stats.counts_by_category;
  const lines = [];

  lines.push(`# 🚀 PR 补充代码审查报告 — \`${report.repo}#${pr.number}\``);
  lines.push("");
  lines.push(`- **PR 标题**：[${pr.title}](${pr.html_url})`);
  lines.push(`- **分支流向**：\`${pr.head_ref}\` → \`${pr.base_ref}\` (\`${pr.head_sha.slice(0, 7)}\`)`);
  lines.push(`- **变更规模**：共 ${stats.total_files} 个文件（纳入源码审查 ${stats.reviewed_files} 个），\`+${stats.additions} / -${stats.deletions}\``);
  lines.push(`- **审查引擎**：\`${report.engine}\`${report.efficiency_score !== null ? ` ｜ **代码效率评分**：**${report.efficiency_score}/100**` : ""}`);
  lines.push("");
  lines.push("## 📋 总体评估");
  lines.push("");
  lines.push(`> ${report.summary}`);
  lines.push("");
  lines.push("| 维度 / 级别 | 数量 | 细分统计 |");
  lines.push("| :--- | :---: | :--- |");
  lines.push(
    `| **按严重级别** | **${findings.length}** | 🔴 HIGH: **${sev.high}** ｜ 🟡 MEDIUM: **${sev.medium}** ｜ 🟢 LOW: **${sev.low}** |`
  );
  lines.push(
    `| **按审查维度** | **${findings.length}** | ⚡ 效率优化: **${cat.efficiency}** ｜ 🐛 潜在Bug: **${cat.bug}** ｜ 🧩 可维护性: **${cat.maintainability}** ｜ 🔒 安全: **${cat.security}** |`
  );
  lines.push("");

  if (findings.length === 0) {
    lines.push("✅ **未检出明显性能瓶颈或高风险缺陷**。");
  } else {
    lines.push("## 🔍 问题清单与优化建议");
    lines.push("");
    for (const f of findings) {
      const cMeta = CATEGORY_META[f.category] || CATEGORY_META.maintainability;
      const sMeta = SEVERITY_META[f.severity] || SEVERITY_META.medium;
      const loc = f.line
        ? f.start_line
          ? `\`${f.path}:L${f.start_line}-L${f.line}\``
          : `\`${f.path}:L${f.line}\``
        : `\`${f.path}\``;
      lines.push(`### [${f.index}] ${sMeta.icon} \`${sMeta.label}\` ${cMeta.icon} ${cMeta.short} — ${f.title}`);
      lines.push(`- **位置**：${loc}${f.inline_eligible ? "（支持精准行级评论）" : "（将汇总至总评）"}`);
      lines.push(`- **分析**：${f.body}`);
      if (f.suggestion !== undefined && f.can_commit_suggestion) {
        lines.push("- **一键替换建议（GitHub Suggestion）**：");
        lines.push("```suggestion");
        lines.push(f.suggestion);
        lines.push("```");
      } else if (f.example_code) {
        const lang = getCodeLangFromPath(f.path);
        lines.push("- **参考优化写法**：");
        lines.push(`\`\`\`${lang}`);
        lines.push(f.example_code);
        lines.push("```");
      }
      lines.push("");
    }
  }

  lines.push("---");
  lines.push("### 💻 本地预览、筛选与一键发布到 GitHub PR");
  lines.push("```bash");
  lines.push(`# 1. 拉取产物（未配云端 Key 时自动调用本机 AI 补齐深度审查）并预览问题列表`);
  lines.push(`gh-pr-review preview -R ${report.repo} --pr ${pr.number}`);
  lines.push("");
  lines.push(`# 2. 交互式勾选编号或确认后一键将行级评论发布到线上 GitHub PR`);
  lines.push(`gh-pr-review publish -R ${report.repo} --pr ${pr.number}`);
  lines.push("```");

  return lines.join("\n");
}

/**
 * Builds the exact payload for GitHub REST API `POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews`.
 */
export function buildInlineReviewPayload(report, selectedFindings, options = {}) {
  const inlineComments = [];
  const nonInlineFindings = [];
  const langOf = (p) => getCodeLangFromPath(p);

  for (const f of selectedFindings) {
    const cMeta = CATEGORY_META[f.category] || CATEGORY_META.maintainability;
    const sMeta = SEVERITY_META[f.severity] || SEVERITY_META.medium;

    if (f.inline_eligible && f.line && !options.summaryOnly) {
      const parts = [
        `**[${cMeta.icon} ${cMeta.label} · ${sMeta.icon} ${sMeta.label}]** ${f.title}`,
        "",
        f.body,
      ];
      if (f.can_commit_suggestion && f.suggestion !== undefined) {
        parts.push("", "```suggestion", f.suggestion, "```");
      } else if (f.example_code) {
        parts.push("", "**参考优化代码：**", `\`\`\`${langOf(f.path)}`, f.example_code, "```");
      }

      const commentObj = {
        path: f.path,
        line: f.line,
        side: "RIGHT",
        body: parts.join("\n"),
      };
      if (f.start_line && f.start_line < f.line) {
        commentObj.start_line = f.start_line;
        commentObj.start_side = "RIGHT";
      }
      inlineComments.push(commentObj);
    } else {
      nonInlineFindings.push(f);
    }
  }

  const catCounts = { efficiency: 0, bug: 0, maintainability: 0, security: 0 };
  for (const f of selectedFindings) {
    catCounts[f.category] = (catCounts[f.category] || 0) + 1;
  }

  const bodyLines = [
    `## 🤖 AI 补充 Code Review（人工确认后发布）`,
    "",
    `> ${report.summary}`,
    "",
    `- **本次同步建议**：共 **${selectedFindings.length}** 条（其中行级精准评论 **${inlineComments.length}** 条）｜ ⚡ 效率优化 **${catCounts.efficiency}** · 🐛 潜在Bug **${catCounts.bug}** · 🧩 可维护性 **${catCounts.maintainability}** · 🔒 安全 **${catCounts.security}**`,
  ];

  if (report.efficiency_score !== null && report.efficiency_score !== undefined) {
    bodyLines.push(`- **代码效率评估**：**${report.efficiency_score}/100**`);
  }

  if (nonInlineFindings.length > 0) {
    bodyLines.push("", "### 📌 全局或跨块补充建议", "");
    for (const f of nonInlineFindings) {
      const cMeta = CATEGORY_META[f.category] || CATEGORY_META.maintainability;
      const sMeta = SEVERITY_META[f.severity] || SEVERITY_META.medium;
      const loc = f.line ? `\`${f.path}:L${f.line}\`` : `\`${f.path}\``;
      bodyLines.push(`- **${sMeta.icon} [${cMeta.short}] ${f.title}** (${loc})：${f.body}`);
      if (f.example_code) {
        bodyLines.push(`  \`\`\`${langOf(f.path)}\n${f.example_code}\n  \`\`\``);
      }
    }
  }

  return {
    commit_id: options.commitId || report.pr.head_sha,
    event: "COMMENT",
    body: bodyLines.join("\n"),
    comments: inlineComments,
  };
}

// ============================================================================
// GitHub Actions Direct CLI Runner
// ============================================================================

async function githubApiGet(endpoint, token) {
  const url = endpoint.startsWith("http") ? endpoint : `https://api.github.com${endpoint}`;
  const resp = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "happylwp-ai-pr-review/1.0",
    },
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`GitHub API GET ${endpoint} failed (${resp.status}): ${errText}`);
  }
  return resp.json();
}

async function runInGitHubActions() {
  const token = process.env.GITHUB_TOKEN;
  const repoFullName = process.env.GITHUB_REPOSITORY;
  if (!token || !repoFullName) {
    throw new Error("Missing GITHUB_TOKEN or GITHUB_REPOSITORY environment variables.");
  }

  let prPayload = null;
  let prNumber = process.env.INPUT_PR_NUMBER ? Number.parseInt(process.env.INPUT_PR_NUMBER, 10) : null;

  if (process.env.GITHUB_EVENT_PATH && fs.existsSync(process.env.GITHUB_EVENT_PATH)) {
    const evt = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    if (evt.pull_request) {
      prPayload = evt.pull_request;
      prNumber = prPayload.number;
    }
  }

  if (!prNumber || Number.isNaN(prNumber)) {
    throw new Error("Could not resolve target PR number from pull_request event or workflow_dispatch input.");
  }

  if (!prPayload) {
    prPayload = await githubApiGet(`/repos/${repoFullName}/pulls/${prNumber}`, token);
  }

  const rawFiles = [];
  for (let page = 1; page <= 3; page += 1) {
    const batch = await githubApiGet(
      `/repos/${repoFullName}/pulls/${prNumber}/files?per_page=100&page=${page}`,
      token
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    rawFiles.push(...batch);
    if (batch.length < 100) break;
  }

  const prMeta = {
    number: prPayload.number,
    title: prPayload.title || "",
    html_url: prPayload.html_url || `https://github.com/${repoFullName}/pull/${prPayload.number}`,
    author: prPayload.user?.login || "",
    base_ref: prPayload.base?.ref || "",
    head_ref: prPayload.head?.ref || "",
    head_sha: prPayload.head?.sha || "",
    body: prPayload.body || "",
  };

  console.log(`[AI-PR-Review] Analyzing ${repoFullName}#${prMeta.number} (${rawFiles.length} changed files)...`);
  const report = await analyzePullRequestData({ repoFullName, prMeta, rawFiles });
  const markdown = renderMarkdownReport(report);

  const outDir = process.env.REVIEW_OUTPUT_DIR || path.join(process.cwd(), ".ai-pr-review-out");
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, "pr-review-report.json");
  const mdPath = path.join(outDir, "pr-review-report.md");
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");
  fs.writeFileSync(mdPath, markdown, "utf8");

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, "utf8");
  }

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `pr_number=${prMeta.number}\nfindings_count=${report.findings.length}\nreport_json=${jsonPath}\n`,
      "utf8"
    );
  }

  console.log(
    `[AI-PR-Review] Done! Engine=${report.engine}, Findings=${report.findings.length}, Output=${jsonPath}`
  );
}

const isDirectEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  runInGitHubActions().catch((err) => {
    console.error("[AI-PR-Review] Fatal error:", err);
    process.exit(1);
  });
}
