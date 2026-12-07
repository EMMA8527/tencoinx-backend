import axios, { AxiosInstance, AxiosRequestConfig, AxiosResponse } from "axios";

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
    private client: AxiosInstance;

    /**
     * @description - Initializes the HttpClient with base configuration.
     * @param config - The base URL and headers configuration.
     */
    constructor(config: HttpClientProviderConfig) {
        this.client = axios.create({
            baseURL: config.baseURL,
            headers: config.headers,
        });

        this.setupInterceptors();
    }

    private setupInterceptors() {
        this.client.interceptors.request.use((config) => {
            // Add logging / tracing if needed
            // console.log({
            //     req: config
            // })
            return config;
        });

        this.client.interceptors.response.use(
            (res) => res,
            (err) => {
                // Normalize errors
                console.log(err?.response?.data)
                return Promise.reject({
                    message: err.response?.data || err.message,
                    status: err.response?.status,
                });
            }
        );
    }

    async get<T = any>(url: string, config?: AxiosRequestConfig): Promise<T> {
        const res = await this.client.get(url, config);
        return res.data;
    }

    async post<T = any>(url: string, data?: any, config?: AxiosRequestConfig): Promise<T> {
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
