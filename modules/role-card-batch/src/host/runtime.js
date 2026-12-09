import { createSillyTavernHost } from './sillyTavern.js';

export async function createRoleBatchHost() {
    const [tavern, tavernLib, extensionsMod, tavernUtils, constants, tavernOpenAI] = await Promise.all([
        import('/script.js'),
        import('/lib.js'),
        import('/scripts/extensions.js'),
        import('/scripts/utils.js'),
        import('/scripts/constants.js'),
        import('/scripts/openai.js'),
    ]);

    const { MEDIA_DISPLAY, MEDIA_SOURCE, MEDIA_TYPE } = constants;
    const mediaApi =
        MEDIA_DISPLAY && MEDIA_SOURCE && MEDIA_TYPE && typeof tavern.getMediaDisplay === 'function'
            ? {
                  getMediaDisplay: tavern.getMediaDisplay,
                  getMediaIndex: tavern.getMediaIndex,
                  MEDIA_DISPLAY,
                  MEDIA_SOURCE,
                  MEDIA_TYPE,
                  canInlineImages:
                      typeof tavernOpenAI.isImageInliningSupported === 'function'
                          ? () => tavernOpenAI.isImageInliningSupported()
                          : undefined,
                  imageExists: async (path) => (await fetch(path, { method: 'HEAD', cache: 'no-store' })).ok,
              }
            : null;

    return createSillyTavernHost({
        extensionSettings: extensionsMod.extension_settings,
        saveSettings: tavern.saveSettingsDebounced,
        saveAndReadSettings: async (name) => {
            if (typeof tavern.saveSettings !== 'function') throw new Error('当前酒馆无法立即保存设置');
            await tavern.saveSettings();
            const response = await fetch('/api/settings/get', {
                method: 'POST', cache: 'no-cache', headers: tavern.getRequestHeaders(), body: '{}',
            });
            if (!response.ok) throw new Error('无法重新读取酒馆设置');
            const data = await response.json();
            return JSON.parse(data.settings).extension_settings?.[name];
        },
        mediaApi,
        roleImageStorage: {
            getBase64Async: tavernUtils.getBase64Async,
            saveBase64AsFile: tavernUtils.saveBase64AsFile,
            getRequestHeaders: tavern.getRequestHeaders,
        },
        parseYaml:
            typeof tavernLib.yaml?.parseDocument === 'function'
                ? (text) => {
                      const document = tavernLib.yaml.parseDocument(text, { uniqueKeys: true });
                      if (document.errors.length) throw new Error('YAML 格式错误');
                      return document.toJS();
                  }
                : null,
        syncMesToSwipe: tavern.syncMesToSwipe,
        syncSwipeToMes: tavern.syncSwipeToMes,
        readSavedChat: async (context) => {
            const character = context.characters?.[context.characterId];
            if (!character?.avatar || !character.chat) throw new Error('无法可靠确认当前聊天文件');
            const response = await fetch('/api/chats/get', {
                method: 'POST',
                cache: 'no-cache',
                headers: tavern.getRequestHeaders(),
                body: JSON.stringify({ ch_name: character.name, file_name: character.chat, avatar_url: character.avatar }),
            });
            if (!response.ok) throw new Error('无法核对酒馆保存的聊天');
            const data = await response.json();
            if (!Array.isArray(data) || !data.length) throw new Error('酒馆没有返回可核对的聊天');
            return data.slice(1);
        },
        swipeReply:
            typeof tavern.swipe === 'function'
                ? (floor, swipeId) =>
                      tavern.swipe(null, 'right', { forceMesId: floor, forceSwipeId: swipeId, forceDuration: 0 })
                : null,
    });
}
