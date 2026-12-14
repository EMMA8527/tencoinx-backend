import { Logger } from "@nestjs/common";
import { cleanJson, redactForLog } from "../utils/text.util";
import axios, { AxiosInstance, AxiosRequestConfig, AxiosResponse } from "axios";

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * `secretBody`: the request carries a one-time code the other side may quote back, so a failure is logged by status only.
 * redactForLog masks runs of six digits; a code can be shorter.
 */
export type HttpRequestConfig = AxiosRequestConfig & { secretBody?: boolean };

export interface HttpClientProviderConfig {
    baseURL: string;
    headers?: Record<string, any>;
}

export type httpMethods = 'get' | 'post';

/**
 * @description - A wrapper class for Axios to handle HTTP requests with pre-configured settings.
 * Includes request and response interceptors for logging and error normalization.
 */
export class HttpClient {
    private readonly logger = new Logger(HttpClient.name);
    private client: AxiosInstance;

    /**
     * @description - Initializes the HttpClient with base configuration.
     * @param config - The base URL and headers configuration.
     */
    constructor(config: HttpClientProviderConfig) {
        this.client = axios.create({
            baseURL: config.baseURL,
            headers: config.headers,
            timeout: REQUEST_TIMEOUT_MS,
        });

        this.setupInterceptors();
    }

    private setupInterceptors() {
        this.client.interceptors.response.use(
            (res) => {
                res.data = cleanJson(res.data);
                return res;
            },
            (err) => {
                // Normalize errors. The axios error itself carries the request headers and body: never log it.
                const data = cleanJson(err.response?.data);
                const detail = err.config?.secretBody ? 'not logged' : redactForLog(data);
                this.logger.warn(
                    `${err.config?.method?.toUpperCase()} ${String(err.config?.url).split('?')[0]} failed (${err.response?.status ?? err.code}): ${detail}`,
                );
                return Promise.reject({
                    message: data || err.message,
                    status: err.response?.status,
                });
            }
        );
    }

    async get<T = any>(url: string, config?: AxiosRequestConfig): Promise<T> {
        const res = await this.client.get(url, config);
        return res.data;
    }

    async post<T = any>(url: string, data?: any, config?: HttpRequestConfig): Promise<T> {
        const res = await this.client.post(url, data, config);
        return res.data;
    }

    async patch<T = any>(url: string, data?: any, config?: AxiosRequestConfig): Promise<T> {
        const res = await this.client.patch(url, data, config);
        return res.data;
    }

    async delete<T = any>(url: string, config?: AxiosRequestConfig): Promise<T> {
        const res = await this.client.delete(url, config);
        return res.data;
    }

    async request(
        method: httpMethods,
        url: string,
        params?: any
    ): Promise<AxiosResponse> {
        const res = await this.client.request({
            method,
            url,
            params,
        });

        return res.data;
    }

}
