// axios 实例及拦截器
import axios from 'axios'
import type { AxiosInstance, AxiosRequestConfig, AxiosResponse } from 'axios'
import { message } from 'ant-design-vue'
import type { ApiResponse } from '@/types'

// 创建 axios 实例，超时 30s
// baseURL 从 .env 的 VITE_API_BASE_URL 读取（直连后端，依赖后端 CORS）
// 未配置时回退到 '/api'（相对路径，依赖部署服务器 nginx 反代）
const instance: AxiosInstance = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL || '/api',
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json'
  }
})

// 请求拦截器：添加 Authorization Bearer token（从 localStorage 读取）
instance.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem('token')
    if (token) {
      config.headers.Authorization = `Bearer ${token}`
    }
    return config
  },
  (error) => Promise.reject(error)
)

// 响应拦截器
instance.interceptors.response.use(
  (response: AxiosResponse<ApiResponse>) => {
    // 正常返回 response.data（即 {code, message, data}）
    return response.data as any
  },
  (error) => {
    if (error.response) {
      const { status, data } = error.response
      if (status === 401) {
        // HTTP 401：清除 token，跳转登录页
        localStorage.removeItem('token')
        localStorage.removeItem('user')
        // 避免在登录页重复跳转
        if (window.location.pathname !== '/login') {
          window.location.href = '/login'
        }
        return Promise.reject(error)
      }
      // 其他错误：显示完整错误详情
      const errMsg = data?.detail || data?.message || error.message || '请求失败'
      message.error(errMsg)
    } else {
      message.error(error.message || '网络错误，请检查网络连接')
    }
    return Promise.reject(error)
  }
)

// 封装请求方法，返回 ApiResponse 响应体
const request = {
  get<T = any>(url: string, config?: AxiosRequestConfig): Promise<ApiResponse<T>> {
    return instance.get(url, config) as unknown as Promise<ApiResponse<T>>
  },
  post<T = any>(url: string, data?: any, config?: AxiosRequestConfig): Promise<ApiResponse<T>> {
    return instance.post(url, data, config) as unknown as Promise<ApiResponse<T>>
  },
  put<T = any>(url: string, data?: any, config?: AxiosRequestConfig): Promise<ApiResponse<T>> {
    return instance.put(url, data, config) as unknown as Promise<ApiResponse<T>>
  },
  patch<T = any>(url: string, data?: any, config?: AxiosRequestConfig): Promise<ApiResponse<T>> {
    return instance.patch(url, data, config) as unknown as Promise<ApiResponse<T>>
  },
  delete<T = any>(url: string, config?: AxiosRequestConfig): Promise<ApiResponse<T>> {
    return instance.delete(url, config) as unknown as Promise<ApiResponse<T>>
  }
}

export default request
