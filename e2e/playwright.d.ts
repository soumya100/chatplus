/* Ambient type declarations for Playwright E2E test suite */
declare module '@playwright/test' {
  export interface Page {
    goto(url: string, options?: any): Promise<any>;
    waitForURL(urlOrPredicate: string | RegExp | ((url: URL) => boolean), options?: any): Promise<any>;
    locator(selector: string, options?: any): any;
    getByRole(role: string, options?: any): any;
    getByText(text: string | RegExp, options?: any): any;
    getByPlaceholder(placeholder: string | RegExp, options?: any): any;
    getByTitle(title: string | RegExp, options?: any): any;
    setViewportSize(size: { width: number; height: number }): Promise<void>;
    evaluate<T = any>(pageFunction: any, ...args: any[]): Promise<T>;
    waitForEvent(event: string, options?: any): Promise<any>;
    on(event: "download", listener: () => void): Page;
    off(event: "download", listener: () => void): Page;
    route(url: string, handler: (route: { request(): { postDataJSON(): any }; fulfill(options: { status: number; contentType: string; body: string }): Promise<void> }) => Promise<void>): Promise<void>;
    reload(options?: any): Promise<any>;
    keyboard: {
      press(key: string): Promise<void>;
    };
    context(): {
      storageState(options: { path: string }): Promise<any>;
    };
    url(): string;
  }

  export interface TestType {
    (name: string, body: (fixtures: { page: Page }) => Promise<void>): void;
    describe: {
      (name: string, body: () => void): void;
      skip(condition: boolean, reason?: string): void;
    };
    skip(condition: boolean, reason?: string): void;
    use(options: any): void;
  }

  export const test: TestType;
  export const setup: TestType;
  export const expect: any;
  export function defineConfig(config: any): any;
  export const devices: Record<string, any>;
}
