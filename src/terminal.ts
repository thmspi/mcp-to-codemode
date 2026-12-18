import { styleText } from 'node:util';

type Style = Parameters<typeof styleText>[0];
export function paint(style: Style, value: string): string {
  return process.stdout.isTTY && process.env.NO_COLOR === undefined
    ? styleText(style, value, { validateStream: false })
    : value;
}
