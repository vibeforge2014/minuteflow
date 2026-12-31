/** 程序入口：平时打开主应用；带 --mcp 时只当外部助手的只读会议服务。 */
await import(process.argv.includes("--mcp") ? "./mcp.mjs" : "./main.mjs");
