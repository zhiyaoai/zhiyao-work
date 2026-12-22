<script setup lang="ts">
// 公告管理：创建 / 编辑 / 发布 / 归档 / 撤回 / 删除
import { ref, reactive, onMounted, h } from 'vue'
import { message, Modal } from 'ant-design-vue'
import dayjs from 'dayjs'
import {
  ReloadOutlined,
  PlusOutlined,
  DeleteOutlined,
  SoundOutlined,
  PushpinOutlined,
  EyeOutlined,
  EditOutlined
} from '@ant-design/icons-vue'
import type { TableColumnsType } from 'ant-design-vue'
import {
  getAnnouncements,
  createAnnouncement,
  updateAnnouncement,
  toggleAnnouncementStatus,
  deleteAnnouncement
} from '@/api/operation'
import type { Announcement, AnnouncementQueryParams } from '@/types'

const listLoading = ref(false)
const modalVisible = ref(false)
const submitting = ref(false)
const editingId = ref<number | null>(null)
const viewVisible = ref(false)
const viewing = ref<Announcement | null>(null)

const form = reactive({
  title: '',
  content: '',
  type: 'notice' as 'notice' | 'update' | 'activity',
  pinned: false,
  expires_at: '' as string
})

const pagination = reactive({
  current: 1,
  pageSize: 10,
  total: 0,
  showTotal: (total: number) => `共 ${total} 条`
})

const filterStatus = ref<string | undefined>(undefined)
const dataList = ref<Announcement[]>([])

const columns: TableColumnsType = [
  { title: 'ID', dataIndex: 'id', width: 70 },
  { title: '标题', key: 'title', ellipsis: true, width: 220 },
  { title: '类型', key: 'type', width: 100 },
  { title: '状态', key: 'status', width: 100 },
  { title: '置顶', key: 'pinned', width: 70 },
  { title: '发布时间', key: 'published_at', width: 170 },
  { title: '过期时间', key: 'expires_at', width: 170 },
  { title: '更新时间', key: 'updated_at', width: 170 },
  { title: '操作', key: 'action', width: 230, fixed: 'right' }
]

async function fetchList() {
  listLoading.value = true
  try {
    const params: AnnouncementQueryParams = {
      page: pagination.current,
      page_size: pagination.pageSize
    }
    if (filterStatus.value) params.status = filterStatus.value
    const res = await getAnnouncements(params)
    dataList.value = res.data.items
    pagination.total = res.data.total
  } finally {
    listLoading.value = false
  }
}

function handleTableChange(p: { current: number; pageSize: number }) {
  pagination.current = p.current
  pagination.pageSize = p.pageSize
  fetchList()
}

function handleFilterChange() {
  pagination.current = 1
  fetchList()
}

function openCreate() {
  editingId.value = null
  form.title = ''
  form.content = ''
  form.type = 'notice'
  form.pinned = false
  form.expires_at = ''
  modalVisible.value = true
}

function openEdit(record: Announcement) {
  editingId.value = record.id
  form.title = record.title
  form.content = record.content
  form.type = record.type
  form.pinned = record.pinned
  form.expires_at = record.expires_at ? record.expires_at.slice(0, 16) : ''
  modalVisible.value = true
}

async function handleSubmit(publishNow: boolean) {
  if (!form.title.trim()) {
    message.warning('请填写公告标题')
    return
  }
  if (!form.content.trim()) {
    message.warning('请填写公告正文')
    return
  }
  submitting.value = true
  try {
    const expiresAt = form.expires_at ? new Date(form.expires_at).toISOString() : null
    if (editingId.value) {
      await updateAnnouncement(editingId.value, {
        title: form.title.trim(),
        content: form.content,
        type: form.type,
        pinned: form.pinned,
        expires_at: expiresAt,
        ...(publishNow ? { status: 'published' as const } : {})
      })
      message.success(publishNow ? '更新并发布成功' : '更新成功')
    } else {
      await createAnnouncement({
        title: form.title.trim(),
        content: form.content,
        type: form.type,
        pinned: form.pinned,
        expires_at: expiresAt,
        status: publishNow ? 'published' : 'draft'
      })
      message.success(publishNow ? '创建并发布成功' : '已保存为草稿')
    }
    modalVisible.value = false
    fetchList()
  } finally {
    submitting.value = false
  }
}

async function handleToggle(record: Announcement, action: 'publish' | 'archive' | 'revert') {
  await toggleAnnouncementStatus(record.id, action)
  message.success(
    action === 'publish' ? '已发布' : action === 'archive' ? '已归档下线' : '已撤回为草稿'
  )
  fetchList()
}

function handleDelete(record: Announcement) {
  Modal.confirm({
    title: '确认删除',
    content: `确认删除公告 "${record.title}" 吗？此操作不可恢复。已下线公告建议归档保留。`,
    okText: '删除',
    okType: 'danger',
    cancelText: '取消',
    onOk: async () => {
      await deleteAnnouncement(record.id)
      message.success('删除成功')
      fetchList()
    }
  })
}

function openView(record: Announcement) {
  viewing.value = record
  viewVisible.value = true
}

function formatDate(date: string | null) {
  if (!date) return '-'
  // P1 修复（2026-09，R-9）：格式化统一用 dayjs，与过期判定同一时间解析口径
  return dayjs(date).format('YYYY-MM-DD HH:mm')
}

function isExpired(record: Announcement) {
  if (!record.expires_at) return false
  // P1 修复（2026-09，R-9）：过期判定统一用 dayjs 同口径比较（本地时区一致），
  // 替代原字符串截断/混用解析，与提交侧 toISOString() 写入的时间戳语义一致
  return dayjs(record.expires_at).isBefore(dayjs())
}

onMounted(() => {
  fetchList()
})
</script>

<template>
  <div class="announcements-page">
    <div class="page-header">
      <h2 class="page-title">公告管理</h2>
      <a-space>
        <a-button :icon="h(ReloadOutlined)" :loading="listLoading" @click="fetchList">刷新</a-button>
        <a-button type="primary" :icon="h(PlusOutlined)" @click="openCreate">新建公告</a-button>
      </a-space>
    </div>

    <!-- 列表 -->
    <a-card class="list-card" :bordered="false">
      <template #title>
        <span><SoundOutlined /> 公告列表</span>
      </template>
      <template #extra>
        <a-space>
          <a-select
            v-model:value="filterStatus"
            placeholder="按状态筛选"
            allow-clear
            style="width: 140px"
            @change="handleFilterChange"
          >
            <a-select-option value="draft">草稿</a-select-option>
            <a-select-option value="published">已发布</a-select-option>
            <a-select-option value="archived">已归档</a-select-option>
          </a-select>
        </a-space>
      </template>

      <a-table
        :columns="columns"
        :data-source="dataList"
        :loading="listLoading"
        :pagination="pagination"
        :scroll="{ x: 1300 }"
        row-key="id"
        size="middle"
        @change="handleTableChange"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'title'">
            <span>{{ record.title }}</span>
            <PushpinOutlined v-if="record.pinned" class="pin-icon" />
          </template>
          <template v-else-if="column.key === 'type'">
            <a-tag v-if="record.type === 'notice'" color="blue">通知</a-tag>
            <a-tag v-else-if="record.type === 'update'" color="green">更新</a-tag>
            <a-tag v-else color="orange">活动</a-tag>
          </template>
          <template v-else-if="column.key === 'status'">
            <a-tag v-if="record.status === 'draft'" color="default">草稿</a-tag>
            <a-tag v-else-if="record.status === 'published'" :color="isExpired(record) ? 'default' : 'green'">
              {{ isExpired(record) ? '已过期' : '已发布' }}
            </a-tag>
            <a-tag v-else color="red">已归档</a-tag>
          </template>
          <template v-else-if="column.key === 'pinned'">
            <PushpinOutlined v-if="record.pinned" class="pin-icon" />
            <span v-else>-</span>
          </template>
          <template v-else-if="column.key === 'published_at'">
            {{ formatDate(record.published_at) }}
          </template>
          <template v-else-if="column.key === 'expires_at'">
            <span v-if="record.expires_at">{{ formatDate(record.expires_at) }}</span>
            <a-tag v-else color="blue">长期有效</a-tag>
          </template>
          <template v-else-if="column.key === 'updated_at'">
            {{ formatDate(record.updated_at) }}
          </template>
          <template v-else-if="column.key === 'action'">
            <a-space>
              <a-button type="link" size="small" :icon="h(EyeOutlined)" @click="openView(record)" />
              <a-button
                v-if="record.status !== 'published'"
                type="link"
                size="small"
                @click="handleToggle(record, 'publish')"
              >
                发布
              </a-button>
              <a-button
                v-else
                type="link"
                size="small"
                @click="handleToggle(record, 'revert')"
              >
                撤回
              </a-button>
              <a-button
                v-if="record.status === 'published'"
                type="link"
                size="small"
                danger
                @click="handleToggle(record, 'archive')"
              >
                归档
              </a-button>
              <a-button type="link" size="small" :icon="h(EditOutlined)" @click="openEdit(record)" />
              <a-button
                type="link"
                size="small"
                danger
                :icon="h(DeleteOutlined)"
                @click="handleDelete(record)"
              />
            </a-space>
          </template>
        </template>
      </a-table>
    </a-card>

    <!-- 新建/编辑弹窗 -->
    <a-modal
      v-model:open="modalVisible"
      :title="editingId ? '编辑公告' : '新建公告'"
      :confirm-loading="submitting"
      width="640px"
      :ok-text="editingId ? '保存' : '存为草稿'"
      cancel-text="取消"
      @ok="handleSubmit(false)"
    >
      <template #footer>
        <a-button @click="modalVisible = false">取消</a-button>
        <a-button :loading="submitting" @click="handleSubmit(false)">
          {{ editingId ? '保存' : '存为草稿' }}
        </a-button>
        <a-button type="primary" :loading="submitting" @click="handleSubmit(true)">
          {{ editingId ? '保存并发布' : '立即发布' }}
        </a-button>
      </template>
      <a-form layout="vertical">
        <a-form-item label="公告标题" required>
          <a-input v-model:value="form.title" :maxlength="200" show-count placeholder="如：国庆假期服务安排" />
        </a-form-item>
        <a-form-item label="公告类型">
          <a-radio-group v-model:value="form.type">
            <a-radio value="notice">通知</a-radio>
            <a-radio value="update">产品更新</a-radio>
            <a-radio value="activity">活动运营</a-radio>
          </a-radio-group>
        </a-form-item>
        <a-form-item label="公告正文" required>
          <a-textarea
            v-model:value="form.content"
            :rows="8"
            placeholder="支持多行文本，客户端弹窗展示"
          />
        </a-form-item>
        <a-form-item label="过期时间（可选）">
          <a-input
            v-model:value="form.expires_at"
            type="datetime-local"
            style="width: 100%"
          />
          <div class="form-hint">过期后客户端不再展示该公告；留空表示长期有效</div>
        </a-form-item>
        <a-form-item>
          <a-checkbox v-model:checked="form.pinned">
            <PushpinOutlined /> 置顶展示（客户端列表中排在最前）
          </a-checkbox>
        </a-form-item>
      </a-form>
    </a-modal>

    <!-- 查看弹窗 -->
    <a-modal v-model:open="viewVisible" :title="viewing?.title" :footer="null" width="560px">
      <div v-if="viewing" class="view-body">
        <div class="view-meta">
          <a-tag v-if="viewing.type === 'notice'" color="blue">通知</a-tag>
          <a-tag v-else-if="viewing.type === 'update'" color="green">更新</a-tag>
          <a-tag v-else color="orange">活动</a-tag>
          <span v-if="viewing.published_at" class="view-time">
            发布于 {{ formatDate(viewing.published_at) }}
          </span>
        </div>
        <pre class="view-content">{{ viewing.content }}</pre>
      </div>
    </a-modal>
  </div>
</template>

<style scoped>
.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
}

.page-title {
  font-size: 24px;
  font-weight: 600;
  margin: 0;
}

.list-card {
  border-radius: 12px;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
}

.pin-icon {
  color: #f59e0b;
  margin-left: 6px;
}

.form-hint {
  margin-top: 4px;
  font-size: 12px;
  color: #9ca3af;
  line-height: 1.4;
}

.view-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}

.view-time {
  font-size: 12px;
  color: #9ca3af;
}

.view-content {
  white-space: pre-wrap;
  word-break: break-word;
  font-family: inherit;
  font-size: 14px;
  line-height: 1.7;
  margin: 0;
  color: #374151;
}
</style>
