import { RequestMetadata } from './requestMetadata';

export interface SelectedRequest {
    text: string;

    metadatas: Map<RequestMetadata, string | undefined>;

    /** `# @expect` lines of the block, variables resolved. */
    expects?: string[];

    /** Set for a SQL block: `text` holds the statement with $1, $2, ... */
    sql?: {
        values: string[];
        unresolved: string[];
        databaseUrlVariable?: string;
    };
}