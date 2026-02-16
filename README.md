# Cloudflare-R2-Web | 基于 **Cloudflare** 的文件存储桶

 - 利用 **Cloudflare** 的 **Workers & Pages** **R2 object storage** **Workers KV** 搭建文件存储与分享平台
 - 本项目基于**EdgeStash**修改

## 新增功能
- **文件拖拽上传**
- **文件拖拽进文件夹**
- **多文件打包下载**
- **多文件分享**
- **多线程上传**
- **多文件操作**
- **修复在线预览问题**
- **更改界面**

## 部署绑定

| 配置   | 变量名          |
| :----- | :----------------------------- |
| `R2` | `R2_BUCKET` |
| `KV` | `KV_STORE` |
| `管理员密码` | `ADMIN_PASSWORD`|

##  API 接口参考

| 方法   | 路径                           | 说明                       |
| :----- | :----------------------------- | :------------------------- |
| **认证** |                              |                            |
| `POST` | `/api/login`                   | 管理员或用户登录           |
| `POST` | `/api/logout`                  | 退出登录                   |
| `GET`  | `/api/auth/check`              | 检查当前登录状态           |
| **文件管理** |                            |                            |
| `GET`  | `/api/files/*`                 | 获取指定路径下的文件和文件夹 |
| `POST` | `/api/files/*`                 | 上传文件到指定路径         |
| `PUT`  | `/api/files/*`                 | 重命名文件或文件夹         |
| `DELETE`| `/api/files/*`                 | 删除文件或文件夹           |
| `POST` | `/api/folders`                 | 创建新文件夹               |
| `GET`  | `/api/download/*`              | 下载文件                   |
| `GET`  | `/api/preview/*`               | 获取文件内容用于在线预览   |
| **分享管理** |                            |                            |
| `POST` | `/api/share`                   | 为文件创建分享链接         |
| `GET`  | `/api/share/:id`               | 获取分享链接信息           |
| `POST` | `/api/share/:id/download`      | 下载分享的文件             |
| **管理后台** |                            |                            |
| `GET`  | `/api/admin/stats`             | 获取统计数据               |
| `GET`  | `/api/admin/shares`            | 列出所有分享链接           |
| `DELETE`| `/api/admin/shares/:id`        | 删除指定的分享链接         |
| `GET`  | `/api/admin/users`             | 列出所有授权用户           |
| `POST` | `/api/admin/users`             | 创建新用户                 |
| `DELETE`| `/api/admin/users/:email`      | 删除指定用户               |


---
## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=MillerNycar/Cloudflare-R2-Web&type=date&legend=top-left)](https://www.star-history.com/#MillerNycar/Cloudflare-R2-Web&type=date&legend=top-left)
