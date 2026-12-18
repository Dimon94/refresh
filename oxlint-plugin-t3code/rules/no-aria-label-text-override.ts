import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { unwrapExpression } from "../utils.ts";

const INTERACTIVE_ELEMENTS = new Set(["button", "a", "summary", "Switch"]);
const MESSAGE_CALL_NAMES = new Set(["m", "msg", "t", "gt"]);
const NON_TEXT_ELEMENTS = new Set([
  "svg",
  "img",
  "path",
  "circle",
  "rect",
  "Switch",
  "input",
  "textarea",
  "select",
]);
const VISIBLE_TEXT_CHAR = /[\p{L}\p{N}]/u;
const ICON_IDENTIFIER_PATTERN = /(?:^icon$|Icon$|^emoji$|Emoji$|^glyph$|Glyph$)/u;
const SR_ONLY_PATTERN = /(?:^|\s)sr-only(?:\s|$)/u;

const MESSAGE =
  "Do not override visible text with a static or generic aria-label (WCAG 2.2 SC 2.5.3 Label in Name). Include the visible text at the start of aria-label, remove aria-label, or use aria-labelledby.";

type StaticOrMessageAriaLabel =
  | { readonly kind: "static"; readonly text: string }
  | { readonly kind: "message"; readonly source: string };

interface VisibleTextInfo {
  hasVisibleText: boolean;
  readonly staticTexts: Array<string>;
  readonly expressionSources: Array<string>;
}

function getJsxElementName(opening: ESTree.JSXOpeningElement): string | null {
  return opening.name.type === "JSXIdentifier" ? opening.name.name : null;
}

function findAttribute(
  opening: ESTree.JSXOpeningElement,
  name: string,
): ESTree.JSXAttribute | null {
  for (const attr of opening.attributes) {
    if (
      attr.type === "JSXAttribute" &&
      attr.name.type === "JSXIdentifier" &&
      attr.name.name === name
    ) {
      return attr;
    }
  }
  return null;
}

function isAriaHidden(opening: ESTree.JSXOpeningElement): boolean {
  const attr = findAttribute(opening, "aria-hidden");
  if (!attr) return false;
  if (attr.value === null) return true;
  if (attr.value.type === "Literal") {
    return attr.value.value !== "false";
  }
  if (attr.value.type === "JSXExpressionContainer") {
    const expr = unwrapExpression(attr.value.expression);
    if (Option.isSome(expr) && expr.value.type === "Literal") {
      return expr.value.value === true || expr.value.value === "true";
    }
  }
  return false;
}

function hasSrOnlyClass(opening: ESTree.JSXOpeningElement): boolean {
  const attr = findAttribute(opening, "className") ?? findAttribute(opening, "class");
  if (!attr?.value) return false;
  if (attr.value.type === "Literal" && typeof attr.value.value === "string") {
    return SR_ONLY_PATTERN.test(attr.value.value);
  }
  if (attr.value.type === "JSXExpressionContainer") {
    const expr = unwrapExpression(attr.value.expression);
    if (
      Option.isSome(expr) &&
      expr.value.type === "Literal" &&
      typeof expr.value.value === "string"
    ) {
      return SR_ONLY_PATTERN.test(expr.value.value);
    }
  }
  return false;
}

function getStaticOrMessageAriaLabel(
  attr: ESTree.JSXAttribute,
  getText: (node: ESTree.Node) => string,
): StaticOrMessageAriaLabel | null {
  if (!attr.value) return null;
  if (attr.value.type === "Literal" && typeof attr.value.value === "string") {
    return { kind: "static", text: attr.value.value };
  }
  if (attr.value.type !== "JSXExpressionContainer") return null;

  const unwrapped = unwrapExpression(attr.value.expression);
  if (Option.isNone(unwrapped)) return null;
  const expr = unwrapped.value;

  if (expr.type === "Literal" && typeof expr.value === "string") {
    return { kind: "static", text: expr.value };
  }
  if (expr.type === "TemplateLiteral" && expr.expressions.length === 0) {
    return { kind: "static", text: expr.quasis[0]?.value.cooked ?? "" };
  }
  if (
    expr.type === "CallExpression" &&
    expr.callee.type === "Identifier" &&
    MESSAGE_CALL_NAMES.has(expr.callee.name)
  ) {
    return { kind: "message", source: getText(expr) };
  }

  return null;
}

function collectExpressionText(
  node: ESTree.Node,
  info: VisibleTextInfo,
  getText: (node: ESTree.Node) => string,
  excludeNode?: ESTree.JSXElement,
): void {
  const unwrapped = unwrapExpression(node);
  if (Option.isNone(unwrapped)) return;
  const expr = unwrapped.value;

  switch (expr.type) {
    case "Literal": {
      if (typeof expr.value === "string" && VISIBLE_TEXT_CHAR.test(expr.value)) {
        info.hasVisibleText = true;
        info.staticTexts.push(expr.value.trim());
      } else if (typeof expr.value === "number") {
        info.hasVisibleText = true;
        info.staticTexts.push(String(expr.value));
      }
      return;
    }
    case "TemplateLiteral": {
      info.hasVisibleText = true;
      if (expr.expressions.length === 0) {
        const text = expr.quasis[0]?.value.cooked?.trim() ?? "";
        if (VISIBLE_TEXT_CHAR.test(text)) info.staticTexts.push(text);
      } else {
        info.expressionSources.push(getText(expr));
      }
      return;
    }
    case "JSXElement": {
      if (expr === excludeNode) return;
      collectElementText(expr, info, getText, excludeNode);
      return;
    }
    case "JSXFragment": {
      collectChildrenText(expr.children, info, getText, excludeNode);
      return;
    }
    case "ConditionalExpression": {
      collectExpressionText(expr.consequent, info, getText, excludeNode);
      collectExpressionText(expr.alternate, info, getText, excludeNode);
      return;
    }
    case "LogicalExpression": {
      if (expr.operator === "||" || expr.operator === "??") {
        collectExpressionText(expr.left, info, getText, excludeNode);
      }
      collectExpressionText(expr.right, info, getText, excludeNode);
      return;
    }
    case "Identifier": {
      if (expr.name === "undefined" || ICON_IDENTIFIER_PATTERN.test(expr.name)) return;
      info.hasVisibleText = true;
      info.expressionSources.push(getText(expr));
      return;
    }
    case "MemberExpression": {
      if (
        !expr.computed &&
        expr.property.type === "Identifier" &&
        ICON_IDENTIFIER_PATTERN.test(expr.property.name)
      ) {
        return;
      }
      info.hasVisibleText = true;
      info.expressionSources.push(getText(expr));
      return;
    }
    case "CallExpression":
    case "TaggedTemplateExpression":
    case "BinaryExpression": {
      info.hasVisibleText = true;
      info.expressionSources.push(getText(expr));
      return;
    }
    default:
      return;
  }
}

function collectElementText(
  element: ESTree.JSXElement,
  info: VisibleTextInfo,
  getText: (node: ESTree.Node) => string,
  excludeNode?: ESTree.JSXElement,
): void {
  if (element === excludeNode) return;
  const tagName = getJsxElementName(element.openingElement);
  if (tagName !== null && NON_TEXT_ELEMENTS.has(tagName)) return;
  if (isAriaHidden(element.openingElement) || hasSrOnlyClass(element.openingElement)) return;
  collectChildrenText(element.children, info, getText, excludeNode);
}

function collectChildrenText(
  children: ReadonlyArray<ESTree.JSXChild>,
  info: VisibleTextInfo,
  getText: (node: ESTree.Node) => string,
  excludeNode?: ESTree.JSXElement,
): void {
  for (const child of children) {
    if (child.type === "JSXText") {
      if (VISIBLE_TEXT_CHAR.test(child.value)) {
        info.hasVisibleText = true;
        info.staticTexts.push(child.value.trim());
      }
      continue;
    }
    if (child.type === "JSXExpressionContainer") {
      if (child.expression.type !== "JSXEmptyExpression") {
        collectExpressionText(child.expression, info, getText, excludeNode);
      }
      continue;
    }
    if (child.type === "JSXElement") {
      collectElementText(child, info, getText, excludeNode);
      continue;
    }
    if (child.type === "JSXFragment") {
      collectChildrenText(child.children, info, getText, excludeNode);
    }
  }
}

function getRenderPropHost(node: ESTree.JSXElement): ESTree.JSXElement | null {
  const parent = node.parent;
  if (!parent || parent.type !== "JSXExpressionContainer") return null;
  const attr = parent.parent;
  if (
    !attr ||
    attr.type !== "JSXAttribute" ||
    attr.name.type !== "JSXIdentifier" ||
    attr.name.name !== "render"
  ) {
    return null;
  }
  const opening = attr.parent;
  if (!opening || opening.type !== "JSXOpeningElement") return null;
  const host = opening.parent;
  return host && host.type === "JSXElement" ? host : null;
}

function findEnclosingLabel(node: ESTree.JSXElement): ESTree.JSXElement | null {
  let current: ESTree.Node | null | undefined = node.parent;
  while (current) {
    if (current.type === "JSXElement" && getJsxElementName(current.openingElement) === "label") {
      return current;
    }
    if (
      current.type !== "JSXElement" &&
      current.type !== "JSXFragment" &&
      current.type !== "JSXExpressionContainer"
    ) {
      return null;
    }
    current = current.parent;
  }
  return null;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow static or generic aria-label attributes that drop visible text on interactive JSX elements (WCAG 2.2 SC 2.5.3).",
    },
  },
  create(context) {
    const getText = (node: ESTree.Node) => context.sourceCode.getText(node);

    return {
      JSXElement(node) {
        const tagName = getJsxElementName(node.openingElement);
        if (tagName === null || !INTERACTIVE_ELEMENTS.has(tagName)) return;

        const ariaLabelAttr = findAttribute(node.openingElement, "aria-label");
        if (!ariaLabelAttr) return;

        const ariaLabel = getStaticOrMessageAriaLabel(ariaLabelAttr, getText);
        if (!ariaLabel) return;

        const visible: VisibleTextInfo = {
          hasVisibleText: false,
          staticTexts: [],
          expressionSources: [],
        };

        if (node.children.length > 0) {
          collectChildrenText(node.children, visible, getText);
        } else {
          // Base UI triggers pass the interactive element via `render={<button ... />}` while
          // placing visible children on the enclosing trigger element.
          const renderHost = getRenderPropHost(node);
          if (renderHost) {
            collectChildrenText(renderHost.children, visible, getText);
          } else if (tagName === "Switch") {
            const labelHost = findEnclosingLabel(node);
            if (labelHost) {
              collectChildrenText(labelHost.children, visible, getText, node);
            }
          }
        }

        if (!visible.hasVisibleText) return;

        if (
          ariaLabel.kind === "static" &&
          visible.expressionSources.length === 0 &&
          visible.staticTexts.length > 0
        ) {
          const normalizedVisible = visible.staticTexts
            .join(" ")
            .replace(/\s+/gu, " ")
            .toLowerCase();
          const normalizedAria = ariaLabel.text.replace(/\s+/gu, " ").toLowerCase();
          if (normalizedAria.includes(normalizedVisible)) return;
        }

        if (
          ariaLabel.kind === "message" &&
          visible.staticTexts.length === 0 &&
          visible.expressionSources.length === 1 &&
          visible.expressionSources[0] === ariaLabel.source
        ) {
          return;
        }

        context.report({
          node: ariaLabelAttr,
          message: MESSAGE,
        });
      },
    };
  },
});
