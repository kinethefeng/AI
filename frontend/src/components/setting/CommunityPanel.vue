<template>
    <div class="community-panel">
        <div class="w-full bg-(--gd-color-surface-elevated) rounded-lg p-6 border border-(--gd-color-border)">
            <h3 class="text-sm font-medium text-(--gd-color-text-primary) mb-2">{{ t('settings.system.community.joinCommunity') }}</h3>
            <p class="text-sm text-(--gd-color-text-secondary) mb-6">{{ t('settings.system.community.communityDesc') }}</p>
            <div class="flex items-center justify-between cursor-pointer p-2 rounded-md hover:bg-(--gd-color-bg) transition-colors"
                @click="openLink(repositoryUrl)">
                <div class="flex items-center space-x-3">
                    <span class="text-lg">🐙</span>
                    <div>
                        <div class="text-sm text-(--gd-color-text-primary)">GitHub</div>
                        <div class="text-xs text-(--gd-color-text-secondary)">{{ repositoryUrl }}</div>
                    </div>
                </div>
                <Link16Regular class="text-(--gd-color-text-secondary) size-4"  />
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import { Link16Regular } from '@vicons/fluent'
import { openInExternalBrowser } from '@/utils/browserUtils'

const { t } = useI18n()

const repositoryUrl = 'https://github.com/kinethefeng/AI'

const openLink = (url: string) => {
    openInExternalBrowser(url)
}
</script>

<style scoped>
.community-panel {
    height: 100%;
    overflow-y: auto;
}
</style>
