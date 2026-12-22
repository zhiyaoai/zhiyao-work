<script setup lang="ts">
// 用户管理页
import { ref, reactive, computed, onMounted } from 'vue'
import { message, Modal } from 'ant-design-vue'
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons-vue'
import type { TableColumnsType } from 'ant-design-vue'
import { getUsers, createUser, updateUser, deleteUser, getUserDetail } from '@/api/user'
import { adjustUserCredits } from '@/api/credit'
import { getConversationDetail } from '@/api/conversation'
import type { User, UserForm, UserDetailData } from '@/types'
import type { ConversationDetail } from '@/types'
// H3：智能体管理并入用户管理——按用户维度打开智能体+模板合并管理抽屉
import UserAgentsDrawer from './UserAgentsDrawer.vue'
// 默认智能体蓝本：所有用户注册后默认拥有的智能体/模板（注册种子配置源）
import DefaultAgentsDrawer from './DefaultAgentsDrawer.vue'

const loading = ref(false)
const dataList = ref<User[]>([])
const total = ref(0)

// 搜索参数
const search = reactive({
  keyword: '',
  status: undefined as string | undefined,
  page: 1,
  page_size: 10
})

// 表格列定义
const columns: TableColumnsType = [
  { title: 'ID', dataIndex: 'id', width: 70 },
  { title: '用户名', key: 'username', width: 160 },
  { title: '邮箱', dataIndex: 'email', width: 200 },
  { title: '手机', dataIndex: 'phone', width: 140 },
  { title: '状态', key: 'status', width: 100 },
  { title: '管理员', key: 'is_admin', width: 90 },
  { title: '积分', key: 'credits', width: 100 },
  { title: '注册时间', dataIndex: 'created_at', width: 170 },
  { title: '操作', key: 'action', width: 300, fixed: 'right' }
]

// ============ 用户详情抽屉 ============
const detailVisible = ref(false)
const detailLoading = ref(false)

// ============ 智能体管理抽屉（H3） ============
const agentsDrawerOpen = ref(false)
const agentsDrawerRef = ref<InstanceType<typeof UserAgentsDrawer>>()

function handleManageAgents(record: User) {
  agentsDrawerRef.value?.openFor({ id: record.id, username: record.username })
}

// ============ 默认智能体蓝本抽屉（注册种子配置） ============
const defaultsDrawerOpen = ref(false)
// 详情数据结构：基本信息 + 订单 + 积分日志 + 对话 + 邀请关系
// （P2 修复（2026-09）：API 分层收口——改用 types 中的 UserDetailData，与下沉后的
// api/user.ts getUserDetail 返回类型对齐）
const detailData = ref<UserDetailData>({
  user: null,
  orders: [],
  credit_logs: [],
  conversations: [],
  invite: { inviter: null, invited: [] }
})

// 详情抽屉内的表格列定义
const orderColumns: TableColumnsType = [
  { title: '订单号', dataIndex: 'order_no', width: 180, ellipsis: true },
  { title: '金额', dataIndex: 'amount', width: 90 },
  { title: '状态', dataIndex: 'status', width: 90 },
  { title: '创建时间', dataIndex: 'created_at', width: 160 }
]
const logColumns: TableColumnsType = [
  { title: '变动量', dataIndex: 'delta', width: 90 },
  { title: '变动后', dataIndex: 'balance_after', width: 90 },
  { title: '来源', dataIndex: 'source', width: 110 },
  { title: '备注', dataIndex: 'remark', width: 160, ellipsis: true },
  { title: '时间', dataIndex: 'created_at', width: 160 }
]
const conversationColumns: TableColumnsType = [
  { title: 'ID', dataIndex: 'id', width: 70 },
  { title: '标题', dataIndex: 'title', width: 200, ellipsis: true },
  { title: '消息数', dataIndex: 'message_count', width: 90, align: 'center' },
  { title: '模型', dataIndex: 'model_name', width: 130 },
  { title: '更新时间', dataIndex: 'updated_at', width: 160 },
  { title: '操作', key: 'conv_action', width: 110 }
]

// ============ 对话消息查看（详情抽屉内二级弹层） ============
const convMsgVisible = ref(false)
const convMsgLoading = ref(false)
const convDetail = ref<ConversationDetail | null>(null)

async function handleViewConvMessages(record: any) {
  convMsgVisible.value = true
  convMsgLoading.value = true
  convDetail.value = null
  try {
    const res = await getConversationDetail(record.id)
    convDetail.value = res.data
  } catch {
    // 错误已在拦截器中提示
  } finally {
    convMsgLoading.value = false
  }
}

function roleConfig(role: string) {
  switch (role) {
    case 'user':
      return { color: 'blue', text: '用户' }
    case 'assistant':
      return { color: 'green', text: '助手' }
    case 'system':
      return { color: 'default', text: '系统' }
    default:
      return { color: 'default', text: role }
  }
}

// 弹窗状态
const modalVisible = ref(false)
const modalTitle = ref('新增用户')
const submitLoading = ref(false)
const formRef = ref()

// 表单数据
const form = reactive<UserForm>({
  username: '',
  email: '',
  password: '',
  phone: '',
  avatar: '',
  status: 'active',
  is_admin: false,
  membership_id: undefined,
  membership_expire_at: '',
  credits: 0
})

// 积分调整量（编辑时用，正数充值，负数扣减）
const creditDelta = ref<number | null>(null)

// 当前编辑的用户 ID
const editingId = ref<number | null>(null)
const isEdit = computed(() => editingId.value !== null)

// 表单校验规则
const rules = {
  username: [{ required: true, message: '请输入用户名', trigger: 'blur' }],
  email: [
    { required: true, message: '请输入邮箱', trigger: 'blur' },
    { type: 'email', message: '邮箱格式不正确', trigger: 'blur' }
  ],
  password: [
    {
      required: false,
      validator: (_rule: any, value: string) => {
        if (!isEdit.value && !value) {
          return Promise.reject('请输入密码')
        }
        if (value && value.length < 6) {
          return Promise.reject('密码至少 6 位')
        }
        return Promise.resolve()
      },
      trigger: 'blur'
    }
  ]
}

// 获取用户列表
async function fetchData() {
  loading.value = true
  try {
    const res = await getUsers({
      page: search.page,
      page_size: search.page_size,
      keyword: search.keyword,
      status: search.status
    })
    dataList.value = res.data.items
    total.value = res.data.total
  } catch {
    // 错误已在拦截器中提示
  } finally {
    loading.value = false
  }
}

// 搜索
function handleSearch() {
  search.page = 1
  fetchData()
}

// 重置搜索
function handleReset() {
  search.keyword = ''
  search.status = undefined
  search.page = 1
  fetchData()
}

// 分页变化
function handleTableChange(pag: any) {
  search.page = pag.current
  search.page_size = pag.pageSize
  fetchData()
}

// 重置表单
function resetForm() {
  form.username = ''
  form.email = ''
  form.password = ''
  form.phone = ''
  form.avatar = ''
  form.status = 'active'
  form.is_admin = false
  form.membership_id = undefined
  form.membership_expire_at = ''
  form.credits = 0
  creditDelta.value = null
  editingId.value = null
}

// 打开新增弹窗
function handleAdd() {
  resetForm()
  modalTitle.value = '新增用户'
  modalVisible.value = true
}

// 打开详情抽屉：调用 GET /admin/users/{id}/detail 聚合接口
async function handleDetail(record: User) {
  detailVisible.value = true
  detailLoading.value = true
  // 重置上一次数据
  detailData.value = {
    user: null,
    orders: [],
    credit_logs: [],
    conversations: [],
    invite: { inviter: null, invited: [] }
  }
  try {
    // P2 修复（2026-09）：API 分层收口——改走 api/user.ts 的 getUserDetail，
    // 不再直调 axios 实例（请求参数/响应处理逻辑不变，纯下沉）
    const res = await getUserDetail(record.id)
    detailData.value = res.data
  } catch {
    // 错误已在拦截器中提示
  } finally {
    detailLoading.value = false
  }
}

// 打开编辑弹窗
function handleEdit(record: User) {
  resetForm()
  modalTitle.value = '编辑用户'
  editingId.value = record.id
  form.username = record.username
  form.email = record.email
  form.phone = record.phone || ''
  form.avatar = record.avatar || ''
  form.status = record.status
  form.is_admin = record.is_admin
  form.membership_id = record.membership_id
  form.membership_expire_at = record.membership_expire_at || ''
  form.credits = record.credits || 0
  creditDelta.value = null
  modalVisible.value = true
}

// 提交表单
async function handleSubmit() {
  try {
    await formRef.value.validate()
    submitLoading.value = true
    const payload: UserForm = { ...form }
    // 编辑时不传空密码
    if (isEdit.value && !payload.password) {
      delete payload.password
    }
    // 空字符串的会员到期时间不发送，避免后端 datetime 解析 422
    if (!payload.membership_expire_at) {
      delete payload.membership_expire_at
    }
    if (editingId.value !== null) {
      // P1 修复（2026-09，R-5）：credits 不随 updateUser 提交（后端 UserUpdate 亦无此字段），
      // 积分只能通过下方的 adjust 接口调整，消除"表单 credits + adjust 接口"双入口；
      // 表单中"当前积分"仅作只读展示
      delete payload.credits
      // P1 修复（2026-09，R-5）：调整交互顺序——先调 adjustUserCredits（原子增减）成功后再
      // updateUser 保存资料；若资料更新失败，积分已生效，明确提示中间态并刷新列表，避免静默
      if (creditDelta.value !== null && creditDelta.value !== 0) {
        await adjustUserCredits({
          user_id: editingId.value,
          delta: creditDelta.value,
          remark: '管理员手动调整'
        })
        try {
          await updateUser(editingId.value, payload)
        } catch {
          // 拦截器已提示接口错误；此处补充中间态说明并同步列表数据
          message.warning('积分已调整但资料保存失败，请重新编辑资料')
          modalVisible.value = false
          fetchData()
          return
        }
      } else {
        await updateUser(editingId.value, payload)
      }
      message.success('更新成功')
    } else {
      await createUser(payload)
      message.success('创建成功')
    }
    modalVisible.value = false
    fetchData()
  } catch (err: any) {
    if (err?.errorFields) return
  } finally {
    submitLoading.value = false
  }
}

// 启用/禁用用户
function handleToggleStatus(record: User) {
  const newStatus = record.status === 'active' ? 'disabled' : 'active'
  const action = newStatus === 'active' ? '启用' : '禁用'
  Modal.confirm({
    title: `确认${action}`,
    content: `确定要${action}用户「${record.username}」吗？`,
    okText: '确定',
    cancelText: '取消',
    onOk: async () => {
      try {
        // P1 修复（2026-09，C-6）：启停只传变更字段 { status }，部分更新（参照 models/configs.vue
        // 的 handleToggleStatus 模式），不再手工拼装整条记录，避免并发时覆盖他人已修改的字段
        await updateUser(record.id, { status: newStatus })
        message.success(`${action}成功`)
        fetchData()
      } catch {
        // 错误已在拦截器中提示
      }
    }
  })
}

// 删除用户
function handleDelete(record: User) {
  Modal.confirm({
    title: '确认删除',
    content: `确定要删除用户「${record.username}」吗？此操作不可恢复。`,
    okText: '删除',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      try {
        await deleteUser(record.id)
        message.success('删除成功')
        fetchData()
      } catch {
        // 错误已在拦截器中提示
      }
    }
  })
}

onMounted(() => {
  fetchData()
})
</script>

<template>
  <div class="users-page">
    <h2 class="page-title">用户管理</h2>

    <!-- 搜索栏 -->
    <div class="search-bar">
      <a-input
        v-model:value="search.keyword"
        placeholder="搜索用户名/邮箱"
        allow-clear
        style="width: 240px"
        @pressEnter="handleSearch"
      />
      <a-select
        v-model:value="search.status"
        placeholder="状态筛选"
        allow-clear
        style="width: 140px"
        :options="[
          { value: 'active', label: '正常' },
          { value: 'disabled', label: '禁用' }
        ]"
      />
      <a-button type="primary" @click="handleSearch">搜索</a-button>
      <a-button @click="handleReset"><ReloadOutlined />重置</a-button>
      <a-button type="primary" ghost @click="handleAdd">
        <PlusOutlined />新增用户
      </a-button>
      <a-button @click="defaultsDrawerOpen = true">默认智能体蓝本</a-button>
    </div>

    <!-- 表格 -->
    <a-table
      :columns="columns"
      :data-source="dataList"
      :loading="loading"
      row-key="id"
      :scroll="{ x: 1300 }"
      :pagination="{
        current: search.page,
        pageSize: search.page_size,
        total: total,
        showSizeChanger: true,
        showTotal: (t: number) => `共 ${t} 条`
      }"
      @change="handleTableChange"
    >
      <!-- 用户名列：头像 + 用户名 -->
      <template #bodyCell="{ column, record }">
        <template v-if="column.key === 'username'">
          <div class="user-cell">
            <a-avatar :size="32" :src="record.avatar">
              {{ record.username?.charAt(0)?.toUpperCase() }}
            </a-avatar>
            <span>{{ record.username }}</span>
          </div>
        </template>
        <!-- 状态列 -->
        <template v-else-if="column.key === 'status'">
          <a-tag :color="record.status === 'active' ? 'green' : 'red'">
            {{ record.status === 'active' ? '正常' : '禁用' }}
          </a-tag>
        </template>
        <!-- 管理员列 -->
        <template v-else-if="column.key === 'is_admin'">
          <a-tag :color="record.is_admin ? 'purple' : 'default'">
            {{ record.is_admin ? '管理员' : '普通' }}
          </a-tag>
        </template>
        <!-- 积分列 -->
        <template v-else-if="column.key === 'credits'">
          <a-tag :color="(record.credits || 0) < 10 ? 'red' : (record.credits || 0) < 50 ? 'orange' : 'green'">
            {{ record.credits || 0 }}
          </a-tag>
        </template>
        <!-- 操作列 -->
        <template v-else-if="column.key === 'action'">
          <span class="table-actions">
            <!-- 详情：打开抽屉显示聚合数据 -->
            <a-button type="link" size="small" @click="handleDetail(record as User)">
              详情
            </a-button>
            <a-button type="link" size="small" @click="handleEdit(record as User)">编辑</a-button>
            <!-- 智能体：按用户维度管理其智能体与关联模板（H2+H3 合并入口） -->
            <a-button type="link" size="small" @click="handleManageAgents(record as User)">
              智能体
            </a-button>
            <a-button
              type="link"
              size="small"
              @click="handleToggleStatus(record as User)"
            >
              {{ record.status === 'active' ? '禁用' : '启用' }}
            </a-button>
            <a-button type="link" size="small" danger @click="handleDelete(record as User)">
              删除
            </a-button>
          </span>
        </template>
      </template>
    </a-table>

    <!-- 新增/编辑弹窗 -->
    <a-modal
      v-model:open="modalVisible"
      :title="modalTitle"
      :confirm-loading="submitLoading"
      width="560px"
      @ok="handleSubmit"
    >
      <a-form
        ref="formRef"
        :model="form"
        :rules="rules"
        layout="horizontal"
        :label-col="{ span: 5 }"
        :wrapper-col="{ span: 18 }"
      >
        <a-form-item label="用户名" name="username">
          <a-input v-model:value="form.username" placeholder="请输入用户名" />
        </a-form-item>
        <a-form-item label="邮箱" name="email">
          <a-input v-model:value="form.email" placeholder="请输入邮箱" />
        </a-form-item>
        <a-form-item label="密码" name="password">
          <a-input-password
            v-model:value="form.password"
            :placeholder="isEdit ? '不修改请留空' : '请输入密码'"
          />
        </a-form-item>
        <a-form-item label="手机号" name="phone">
          <a-input v-model:value="form.phone" placeholder="请输入手机号" />
        </a-form-item>
        <a-form-item label="状态" name="status">
          <a-select
            v-model:value="form.status"
            :options="[
              { value: 'active', label: '正常' },
              { value: 'disabled', label: '禁用' }
            ]"
          />
        </a-form-item>
        <a-form-item label="是否管理员" name="is_admin">
          <a-switch v-model:checked="form.is_admin" />
        </a-form-item>
        <!-- 积分调整（仅编辑时显示） -->
        <a-form-item v-if="isEdit" label="当前积分">
          <span class="credit-display">{{ form.credits ?? 0 }}</span>
        </a-form-item>
        <a-form-item v-if="isEdit" label="积分调整" name="creditDelta">
          <a-input-number
            v-model:value="creditDelta"
            :step="10"
            placeholder="正数充值，负数扣减，0 或留空不调整"
            style="width: 100%"
          />
          <div class="credit-hint">
            调整后: {{ (form.credits ?? 0) + (creditDelta || 0) }} 积分
          </div>
        </a-form-item>
      </a-form>
    </a-modal>

    <!-- 用户详情抽屉：基本信息 + 订单历史 + 积分日志 + 对话历史 + 邀请关系 -->
    <a-drawer
      v-model:open="detailVisible"
      title="用户详情"
      width="900"
      :destroy-on-close="true"
    >
      <a-spin :spinning="detailLoading">
        <!-- 基本信息 -->
        <h3 class="detail-section-title">基本信息</h3>
        <a-descriptions
          v-if="detailData.user"
          :column="2"
          bordered
          size="small"
        >
          <a-descriptions-item label="ID">{{ detailData.user.id }}</a-descriptions-item>
          <a-descriptions-item label="用户名">{{ detailData.user.username }}</a-descriptions-item>
          <a-descriptions-item label="邮箱">{{ detailData.user.email || '-' }}</a-descriptions-item>
          <a-descriptions-item label="手机">{{ detailData.user.phone || '-' }}</a-descriptions-item>
          <a-descriptions-item label="状态">
            <a-tag :color="detailData.user.status === 'active' ? 'green' : 'red'">
              {{ detailData.user.status === 'active' ? '正常' : '禁用' }}
            </a-tag>
          </a-descriptions-item>
          <a-descriptions-item label="管理员">
            <a-tag :color="detailData.user.is_admin ? 'purple' : 'default'">
              {{ detailData.user.is_admin ? '管理员' : '普通' }}
            </a-tag>
          </a-descriptions-item>
          <a-descriptions-item label="积分">{{ detailData.user.credits }}</a-descriptions-item>
          <a-descriptions-item label="会员 ID">{{ detailData.user.membership_id ?? '-' }}</a-descriptions-item>
          <a-descriptions-item label="会员到期" :span="2">
            {{ detailData.user.membership_expire_at || '-' }}
          </a-descriptions-item>
          <a-descriptions-item label="注册时间">{{ detailData.user.created_at }}</a-descriptions-item>
          <a-descriptions-item label="更新时间">{{ detailData.user.updated_at }}</a-descriptions-item>
        </a-descriptions>

        <!-- 邀请关系 -->
        <h3 class="detail-section-title">邀请关系</h3>
        <div v-if="detailData.invite.inviter">
          <p class="invite-line">
            邀请人：
            <a-tag color="blue">
              {{ detailData.invite.inviter.username || `#${detailData.invite.inviter.user_id}` }}
            </a-tag>
            <span class="invite-meta">
              状态：{{ detailData.invite.inviter.status }}
              | 邀请码：{{ detailData.invite.inviter.invite_code }}
            </span>
          </p>
        </div>
        <p v-else class="empty-text">无邀请人（自然注册）</p>

        <h4 class="detail-sub-title">邀请的下级用户（{{ detailData.invite.invited.length }} 人）</h4>
        <a-table
          v-if="detailData.invite.invited.length"
          :columns="[
            { title: '用户ID', dataIndex: 'user_id', width: 80 },
            { title: '用户名', dataIndex: 'username', width: 140 },
            { title: '邀请码', dataIndex: 'invite_code', width: 140 },
            { title: '状态', dataIndex: 'status', width: 90 },
            { title: '已发积分', dataIndex: 'credits_granted', width: 100 },
            { title: '邀请时间', dataIndex: 'created_at', width: 160 }
          ]"
          :data-source="detailData.invite.invited"
          :pagination="false"
          row-key="user_id"
          size="small"
        />
        <p v-else class="empty-text">未邀请任何用户</p>

        <!-- 订单历史 -->
        <h3 class="detail-section-title">订单历史（最近 20 条）</h3>
        <a-table
          :columns="orderColumns"
          :data-source="detailData.orders"
          :pagination="false"
          row-key="id"
          size="small"
        />

        <!-- 积分日志 -->
        <h3 class="detail-section-title">积分日志（最近 50 条）</h3>
        <a-table
          :columns="logColumns"
          :data-source="detailData.credit_logs"
          :pagination="false"
          row-key="id"
          size="small"
        />

        <!-- 对话历史：点击"查看消息"展开完整对话内容（原独立"对话记录"页能力内嵌于此） -->
        <h3 class="detail-section-title">对话历史（最近 20 条）</h3>
        <a-table
          :columns="conversationColumns"
          :data-source="detailData.conversations"
          :pagination="false"
          row-key="id"
          size="small"
        >
          <template #bodyCell="{ column, record }">
            <template v-if="column.key === 'conv_action'">
              <a-button type="link" size="small" @click="handleViewConvMessages(record as any)">
                查看消息
              </a-button>
            </template>
            <template v-else-if="column.dataIndex === 'updated_at'">
              {{ (record as any).updated_at ? (record as any).updated_at.replace('T', ' ').slice(0, 19) : '-' }}
            </template>
          </template>
        </a-table>
      </a-spin>
    </a-drawer>

    <!-- 对话消息弹层：气泡式消息记录（含思考过程折叠） -->
    <a-drawer
      v-model:open="convMsgVisible"
      :title="convDetail ? `对话：${convDetail.title || `#${convDetail.id}`}` : '对话消息'"
      placement="right"
      width="640"
      :destroy-on-close="true"
    >
      <a-spin :spinning="convMsgLoading">
        <template v-if="convDetail">
          <a-descriptions :column="1" bordered size="small" class="detail-desc">
            <a-descriptions-item label="模型">{{ convDetail.model_name || '-' }}</a-descriptions-item>
            <a-descriptions-item label="消息数">{{ convDetail.messages.length }}</a-descriptions-item>
            <a-descriptions-item label="创建时间">{{ convDetail.created_at?.replace('T', ' ').slice(0, 19) }}</a-descriptions-item>
          </a-descriptions>
          <div class="messages-header">
            <span>消息记录</span>
            <a-tag color="blue">{{ convDetail.messages.length }} 条</a-tag>
          </div>
          <div class="message-list">
            <div v-for="msg in convDetail.messages" :key="msg.id" class="message-item">
              <div class="message-meta">
                <a-tag :color="roleConfig(msg.role).color">{{ roleConfig(msg.role).text }}</a-tag>
                <span class="message-time">{{ msg.created_at?.replace('T', ' ').slice(0, 19) }}</span>
              </div>
              <a-collapse
                v-if="msg.thinking"
                :bordered="false"
                class="thinking-collapse"
                :default-active-key="[]"
              >
                <a-collapse-panel key="thinking" header="思考过程">
                  <pre class="message-thinking">{{ msg.thinking }}</pre>
                </a-collapse-panel>
              </a-collapse>
              <pre class="message-content">{{ msg.content }}</pre>
            </div>
            <a-empty v-if="!convDetail.messages.length" description="暂无消息" />
          </div>
        </template>
      </a-spin>
    </a-drawer>
    <!-- 智能体管理抽屉（H3：并入用户管理，按用户维度过滤） -->
    <UserAgentsDrawer ref="agentsDrawerRef" v-model:open="agentsDrawerOpen" />
    <!-- 默认智能体蓝本抽屉（注册种子配置：发放哪些默认智能体/模板给新注册用户） -->
    <DefaultAgentsDrawer v-model:open="defaultsDrawerOpen" />
  </div>
</template>

<style scoped>
.search-bar {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  margin: 20px 0;
  align-items: center;
}

.user-cell {
  display: flex;
  align-items: center;
  gap: 8px;
}

.table-actions a {
  margin-right: 12px;
}

.credit-display {
  font-size: 16px;
  font-weight: 600;
  color: #1677ff;
}

.credit-hint {
  margin-top: 4px;
  font-size: 12px;
  color: #999;
}

/* 详情抽屉样式 */
.detail-section-title {
  font-size: 15px;
  font-weight: 600;
  color: #111827;
  margin: 20px 0 12px;
  padding-bottom: 6px;
  border-bottom: 1px solid #e5e7eb;
}

.detail-sub-title {
  font-size: 13px;
  font-weight: 500;
  color: #4b5563;
  margin: 12px 0 8px;
}

.invite-line {
  margin: 4px 0;
  font-size: 14px;
}

.invite-meta {
  margin-left: 8px;
  color: #6b7280;
  font-size: 12px;
}

.empty-text {
  color: #9ca3af;
  font-size: 13px;
  padding: 8px 0;
}

/* 对话消息弹层样式（自原对话记录页迁移） */
.detail-desc {
  margin-bottom: 16px;
}
.messages-header {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  color: #111827;
  margin: 20px 0 12px;
}
.message-list {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.message-item {
  border: 1px solid #f0f0f0;
  border-radius: 8px;
  padding: 12px;
  background: #fafafa;
}
.message-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.message-time {
  font-size: 12px;
  color: #9ca3af;
}
.thinking-collapse {
  margin-bottom: 8px;
  background: #fffdf5;
}
.message-thinking {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: 'SF Mono', Monaco, Menlo, Consolas, monospace;
  font-size: 12px;
  color: #92400e;
  line-height: 1.6;
}
.message-content {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: 'SF Mono', Monaco, Menlo, Consolas, monospace;
  font-size: 13px;
  color: #1f2937;
  line-height: 1.6;
  background: #fff;
  border-radius: 6px;
  padding: 10px 12px;
}
</style>
