export function readPageSource(input: string | URL): string;
export function importWithStubs(input: string | URL, stubs: Record<string, unknown>, stubbedPaths: string[]): Promise<any>;
export function readPageModuleWithHooks(input: string, hooks: Record<string, string[] | Record<string, string>>): string;
