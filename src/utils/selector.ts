import { EOL } from 'os';
import { Position, Range, TextDocument, TextEditor, window } from 'vscode';
import * as Constants from '../common/constants';
import { fromString as ParseReqMetaKey, RequestMetadata } from '../models/requestMetadata';
import { SelectedRequest } from '../models/SelectedRequest';
import { ExpectLineRegex } from './expectations';
import { SqlRequestLineRegex } from './sqlClient';
import { VariableProcessor } from './variableProcessor';

export interface RequestRangeOptions {
    ignoreCommentLine?: boolean;
    ignoreEmptyLine?: boolean;
    ignoreFileVariableDefinitionLine?: boolean;
    ignoreResponseRange?: boolean;
}

interface PromptVariableDefinition {
    name: string;
    description?: string;
}

export class Selector {
    private static readonly responseStatusLineRegex = /^\s*HTTP\/[\d.]+/;

    public static async getRequest(editor: TextEditor, range: Range | null = null): Promise<SelectedRequest | null> {
        if (!editor.document) {
            return null;
        }

        let selectedText: string | null;
        if (editor.selection.isEmpty || range) {
            const activeLine = range?.start.line ?? editor.selection.active.line;
            if (editor.document.languageId === 'markdown') {
                selectedText = null;

                for (const r of Selector.getMarkdownRestSnippets(editor.document)) {
                    const snippetRange = new Range(r.start.line + 1, 0, r.end.line, 0);
                    if (snippetRange.contains(new Position(activeLine, 0))) {
                        selectedText = editor.document.getText(snippetRange);
                    }
                }

            } else {
                selectedText = this.getDelimitedText(editor.document.getText(), activeLine);
            }
        } else {
            selectedText = editor.document.getText(editor.selection);
        }

        if (selectedText === null) {
            return null;
        }

        // convert request text into lines
        const lines = selectedText.split(Constants.LineSplitterRegex);

        // parse request metadata
        const metadatas = this.parseReqMetadatas(lines);

        // process #@prompt comment metadata
        const promptVariablesDefinitions = this.parsePromptMetadataForVariableDefinitions(metadatas.get(RequestMetadata.Prompt));
        const promptVariables = await this.promptForInput(promptVariablesDefinitions);
        if (!promptVariables) {
            return null;
        }

        // parse actual request lines
        const rawLines = lines.filter(l => !this.isCommentLine(l));
        const requestRange = this.getRequestRanges(rawLines)[0];
        if (!requestRange) {
            return null;
        }

        selectedText = rawLines.slice(requestRange[0], requestRange[1] + 1).join(EOL);

        const expects: string[] = [];
        for (const line of lines) {
            const matched = ExpectLineRegex.exec(line);
            if (matched) {
                expects.push(await VariableProcessor.processRawRequest(matched[1], promptVariables));
            }
        }

        const requestLines = rawLines.slice(requestRange[0], requestRange[1] + 1);
        if (SqlRequestLineRegex.test(requestLines[0])) {
            return { ...await this.bindSql(requestLines.slice(1).join(EOL).trim(), promptVariables), metadatas, expects };
        }

        // variables replacement
        selectedText = await VariableProcessor.processRawRequest(selectedText, promptVariables);

        return {
            text: selectedText,
            metadatas: metadatas,
            expects,
        };
    }

    // A SQL block's {{variables}} become bind parameters ($1, $2, ...), never
    // SQL text, so a value can't change the statement.
    private static async bindSql(sql: string, resolvedVariables: Map<string, string>) {
        const values: string[] = [];
        const unresolved: string[] = [];
        let text = '';
        let lastIndex = 0;
        const regex = /\{{2}(.+?)\}{2}/g;
        let match: RegExpExecArray | null;
        while (match = regex.exec(sql)) {
            text += sql.substring(lastIndex, match.index);
            lastIndex = regex.lastIndex;
            const value = await VariableProcessor.processRawRequest(match[0], resolvedVariables);
            if (value === match[0]) {
                unresolved.push(match[1].trim());
            }
            values.push(value);
            text += `$${values.length}`;
        }
        text += sql.substring(lastIndex);
        const databaseUrlVariable = await VariableProcessor.processRawRequest('{{databaseUrl}}', resolvedVariables);
        return { text, sql: { values, unresolved, databaseUrlVariable } };
    }

    public static parseReqMetadatas(lines: string[]): Map<RequestMetadata, string | undefined> {
        const metadatas = new Map<RequestMetadata, string | undefined>();
        for (const line of lines) {
            if (this.isEmptyLine(line) || this.isFileVariableDefinitionLine(line)) {
                continue;
            }

            if (!this.isCommentLine(line)) {
                // find the first request line
                break;
            }

            // here must be a comment line
            const matched = line.match(Constants.RequestMetadataRegex);
            if (!matched) {
                continue;
            }

            const metaKey = matched[1];
            const metaValue = matched[2];
            const metadata = ParseReqMetaKey(metaKey);
            if (metadata) {
                if (metadata === RequestMetadata.Prompt) {
                    this.handlePromptMetadata(metadatas, line);
                } else {
                    metadatas.set(metadata, metaValue || undefined);
                }
            }
        }
        return metadatas;
    }

    public static getRequestRanges(lines: string[], options?: RequestRangeOptions): [number, number][] {
        options = {
            ignoreCommentLine: true,
            ignoreEmptyLine: true,
            ignoreFileVariableDefinitionLine: true,
            ignoreResponseRange: true,
            ...options
        };
        const requestRanges: [number, number][] = [];
        const delimitedLines = this.getDelimiterRows(lines);
        delimitedLines.push(lines.length);

        let prev = -1;
        for (const current of delimitedLines) {
            let start = prev + 1;
            let end = current - 1;
            while (start <= end) {
                const startLine = lines[start];
                if (options.ignoreResponseRange && this.isResponseStatusLine(startLine)) {
                    break;
                }

                if (options.ignoreCommentLine && this.isCommentLine(startLine)
                    || options.ignoreEmptyLine && this.isEmptyLine(startLine)
                    || options.ignoreFileVariableDefinitionLine && this.isFileVariableDefinitionLine(startLine)) {
                    start++;
                    continue;
                }

                const endLine = lines[end];
                if (options.ignoreCommentLine && this.isCommentLine(endLine)
                    || options.ignoreEmptyLine && this.isEmptyLine(endLine)) {
                    end--;
                    continue;
                }

                requestRanges.push([start, end]);
                break;
            }
            prev = current;
        }

        return requestRanges;
    }

    public static isCommentLine(line: string): boolean {
        return Constants.CommentIdentifiersRegex.test(line);
    }

    public static isEmptyLine(line: string): boolean {
        return line.trim() === '';
    }

    public static isRequestVariableDefinitionLine(line: string): boolean {
        return Constants.RequestVariableDefinitionRegex.test(line);
    }

    public static isFileVariableDefinitionLine(line: string): boolean {
        return Constants.FileVariableDefinitionRegex.test(line);
    }

    public static isResponseStatusLine(line: string): boolean {
        return this.responseStatusLineRegex.test(line);
    }

    public static getRequestVariableDefinitionName(text: string): string | undefined {
        const matched = text.match(Constants.RequestVariableDefinitionRegex);
        return matched?.[1];
    }

    public static getPrompVariableDefinition(text: string): PromptVariableDefinition | undefined {
        const matched = text.match(Constants.PromptCommentRegex);
        if (matched) {
            const name = matched[1];
            const description = matched[2];
            return { name, description };
        }
    }

    public static parsePromptMetadataForVariableDefinitions(text: string | undefined) : PromptVariableDefinition[] {
        const varDefs : PromptVariableDefinition[] = [];
        const parsedDefs = JSON.parse(text || "[]");
        if (Array.isArray(parsedDefs)) {
            for (const parsedDef of parsedDefs) {
                varDefs.push({
                    name: parsedDef['name'],
                    description: parsedDef['description']
                });
            }
        }

        return varDefs;
    }

    public static getDelimitedText(fullText: string, currentLine: number): string | null {
        const lines: string[] = fullText.split(Constants.LineSplitterRegex);
        const delimiterLineNumbers: number[] = this.getDelimiterRows(lines);
        if (delimiterLineNumbers.length === 0) {
            return fullText;
        }

        // return null if cursor is in delimiter line
        if (delimiterLineNumbers.includes(currentLine)) {
            return null;
        }

        if (currentLine < delimiterLineNumbers[0]) {
            return lines.slice(0, delimiterLineNumbers[0]).join(EOL);
        }

        if (currentLine > delimiterLineNumbers[delimiterLineNumbers.length - 1]) {
            return lines.slice(delimiterLineNumbers[delimiterLineNumbers.length - 1] + 1).join(EOL);
        }

        for (let index = 0; index < delimiterLineNumbers.length - 1; index++) {
            const start = delimiterLineNumbers[index];
            const end = delimiterLineNumbers[index + 1];
            if (start < currentLine && currentLine < end) {
                return lines.slice(start + 1, end).join(EOL);
            }
        }

        return null;
    }

    private static getDelimiterRows(lines: string[]): number[] {
        return Object.entries(lines)
            .filter(([, value]) => /^#{3,}/.test(value))
            .map(([index, ]) => +index);
    }

    /**
     * Locates the request block whose '# @name' comment matches the given name,
     * without relying on cursor position or an existing text selection. Returns a
     * range pointing at the first line of that block (never a delimiter line),
     * suitable for passing straight into getRequest().
     */
    public static getRequestRangeByName(document: TextDocument, name: string): Range | null {
        const lines = document.getText().split(Constants.LineSplitterRegex);
        const blockBoundaries = this.getBlockBoundaries(lines);

        for (const [start, end] of blockBoundaries) {
            if (start > end) {
                continue;
            }

            const blockLines = lines.slice(start, end + 1);
            const metadatas = this.parseReqMetadatas(blockLines);
            if (metadatas.get(RequestMetadata.Name) === name) {
                return new Range(new Position(start, 0), new Position(start, 0));
            }
        }

        return null;
    }

    /**
     * Extracts the request block containing the given zero-based line number, with
     * metadata parsed and comment lines stripped, but WITHOUT resolving any
     * {{variables}} -- unlike getRequest(), which resolves them for execution. This
     * keeps {{variables}} literal, which callers converting to a portable format
     * (e.g. a Postman collection) need.
     */
    public static getRequestBlockAt(document: TextDocument, line: number): SelectedRequest | null {
        const lines = document.getText().split(Constants.LineSplitterRegex);
        const blockBoundaries = this.getBlockBoundaries(lines);

        const boundary = blockBoundaries.find(([start, end]) => start <= line && line <= end);
        if (!boundary) {
            return null;
        }

        return this.extractRequestBlock(lines.slice(boundary[0], boundary[1] + 1));
    }

    /**
     * Extracts every request block in the document, in document order, with
     * metadata parsed and comment lines stripped, and {{variables}} left literal
     * (see getRequestBlockAt). Empty blocks (e.g. a trailing '###' with nothing
     * after it) are skipped.
     */
    public static getAllRequestBlocks(document: TextDocument): SelectedRequest[] {
        const lines = document.getText().split(Constants.LineSplitterRegex);
        const blockBoundaries = this.getBlockBoundaries(lines);

        const requests: SelectedRequest[] = [];
        for (const [start, end] of blockBoundaries) {
            if (start > end) {
                continue;
            }

            const block = this.extractRequestBlock(lines.slice(start, end + 1));
            if (block) {
                requests.push(block);
            }
        }

        return requests;
    }

    private static extractRequestBlock(blockLines: string[]): SelectedRequest | null {
        const metadatas = this.parseReqMetadatas(blockLines);

        const rawLines = blockLines.filter(l => !this.isCommentLine(l));
        const requestRange = this.getRequestRanges(rawLines)[0];
        if (!requestRange) {
            return null;
        }

        const text = rawLines.slice(requestRange[0], requestRange[1] + 1).join(EOL);
        return { text, metadatas };
    }

    private static getBlockBoundaries(lines: string[]): [number, number][] {
        const delimiterLineNumbers = this.getDelimiterRows(lines);
        const blockBoundaries: [number, number][] = [];

        if (delimiterLineNumbers.length === 0) {
            blockBoundaries.push([0, lines.length - 1]);
        } else {
            blockBoundaries.push([0, delimiterLineNumbers[0] - 1]);
            for (let index = 0; index < delimiterLineNumbers.length - 1; index++) {
                blockBoundaries.push([delimiterLineNumbers[index] + 1, delimiterLineNumbers[index + 1] - 1]);
            }
            blockBoundaries.push([delimiterLineNumbers[delimiterLineNumbers.length - 1] + 1, lines.length - 1]);
        }

        return blockBoundaries;
    }

    public static* getMarkdownRestSnippets(document: TextDocument): Generator<Range> {
        const snippetStartRegx = new RegExp('^\`\`\`(' + ['http', 'rest'].join('|') + ')$');
        const snippetEndRegx = /^\`\`\`$/;

        let snippetStart: number | null = null;
        for (let i = 0; i < document.lineCount; i++) {
            const lineText = document.lineAt(i).text;

            const matchEnd = lineText.match(snippetEndRegx);
            if (snippetStart !== null && matchEnd) {
                const snippetEnd = i;

                const range = new Range(snippetStart, 0, snippetEnd, 0);
                yield range;

                snippetStart = null;
            } else {
                const matchStart = lineText.match(snippetStartRegx);
                if (matchStart) {
                    snippetStart = i;
                }
            }
        }
    }

    private static handlePromptMetadata(metadatas: Map<RequestMetadata, string | undefined> , text: string) {
        const promptVarDef = this.getPrompVariableDefinition(text);
        if (promptVarDef) {
            const varDefs = this.parsePromptMetadataForVariableDefinitions(metadatas.get(RequestMetadata.Prompt));
            varDefs.push(promptVarDef);
            metadatas.set(RequestMetadata.Prompt, JSON.stringify(varDefs));
        }
    }

    private static async promptForInput(defs: PromptVariableDefinition[]): Promise<Map<string, string> | null> {
        const promptVariables = new Map<string, string>();
        for (const { name, description } of defs) {
            // In name resembles some kind of password prompt, enable password InputBox option
            const passwordPromptNames = ['password', 'Password', 'PASSWORD', 'passwd', 'Passwd', 'PASSWD', 'pass', 'Pass', 'PASS'];
            let password = false;
            if (passwordPromptNames.includes(name)) {
                password = true;
            }
            const value = await window.showInputBox({
                prompt: `Input value for "${name}"`,
                placeHolder: description,
                password: password,
            });
            if (value !== undefined) {
                promptVariables.set(name, value);
            } else {
                return null;
            }
        }
        return promptVariables;
    }

}