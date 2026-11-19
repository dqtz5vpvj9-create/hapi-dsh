/** Plain source references also used by offline protocol/adapter consumers. */
export function selectionQuote(path: string, quote: string, version?: string, zh = false): string {
    return `[${zh ? '选区引用' : 'Document selection'}]\n${zh ? '来源：' : 'Source: '}${path}\n${zh ? '版本：' : 'Revision: '}${version ?? (zh ? '未提供' : 'not reported')}\n${quote.split('\n').map(line => `> ${line}`).join('\n')}\n`
}
