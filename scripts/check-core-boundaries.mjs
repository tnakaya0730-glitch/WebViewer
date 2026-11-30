import { readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../packages/core/src/', import.meta.url));
const allowedDomFile = 'host/createViewer.ts';
const sourceExtensions = new Set(['.ts', '.tsx', '.mts', '.js']);
const violations = [];

async function collect(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collect(path));
    else if (entry.isFile() && [...sourceExtensions].some((extension) => entry.name.endsWith(extension))) files.push(path);
  }
  return files;
}

function isForbiddenCoreModule(specifier) {
  return specifier === 'react' || specifier.startsWith('react/')
    || specifier === 'react-dom' || specifier.startsWith('react-dom/')
    || specifier === '@tauri-apps' || specifier.startsWith('@tauri-apps/');
}

function moduleText(node) {
  return ts.isStringLiteralLike(node) ? node.text : null;
}

const files = await collect(root);
if (files.length === 0) {
  console.error(`Core source directory is empty: ${root}`);
  process.exit(1);
}

const program = ts.createProgram(files, {
  allowJs: true,
  checkJs: false,
  noResolve: false,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
});
const checker = program.getTypeChecker();

for (const file of files) {
  const sourceFile = program.getSourceFile(file);
  if (!sourceFile) continue;
  const rel = relative(root, file).replaceAll('\\', '/');
  const inspectDom = rel !== allowedDomFile;

  function report(node, message) {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    violations.push(`${rel}:${line + 1}: ${message}`);
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier && moduleText(node.moduleSpecifier);
      if (specifier && isForbiddenCoreModule(specifier)) report(node.moduleSpecifier, `Forbidden UI/desktop import '${specifier}' in @webviewer/core`);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const specifier = node.arguments.length ? moduleText(node.arguments[0]) : null;
      if (specifier && isForbiddenCoreModule(specifier)) report(node.arguments[0], `Dynamic UI/desktop import '${specifier}' is forbidden in @webviewer/core`);
    } else if (ts.isImportTypeNode(node)) {
      const specifier = moduleText(node.argument.literal);
      if (specifier && isForbiddenCoreModule(specifier)) report(node.argument.literal, `UI/desktop type import '${specifier}' is forbidden in @webviewer/core`);
    }

    if (inspectDom && ts.isIdentifier(node) && ['document', 'window', 'HTMLElement'].includes(node.text)) {
      const symbol = checker.getSymbolAtLocation(node);
      const declarations = symbol?.declarations ?? [];
      const isDomGlobal = !symbol || declarations.some((declaration) => /[/\\]lib\.dom(?:\.iterable)?\.d\.ts$/i.test(declaration.getSourceFile().fileName));
      if (isDomGlobal) report(node, `DOM global '${node.text}' is forbidden outside ${allowedDomFile}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
}

if (violations.length) {
  console.error(`Core boundary violations (${violations.length}):\n${violations.map((item) => `  ${item}`).join('\n')}`);
  process.exitCode = 1;
} else {
  console.log(`Core boundary check passed (${files.length} source files).`);
}
