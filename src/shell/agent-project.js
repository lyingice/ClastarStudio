/* ============================================================
   AI 项目工具（无头）
   - 扫描工作区里可 3D 预览的卡片
   - 新建实体装备预览卡（原版盔甲 / 各类装备纹理）
   - 给已有方块卡挂 Minecraft 方块模型 JSON
   - 打开方块 / 复合纹理 / 实体预览
   结果只返回摘要，不回传纹理 dataURL。
   ============================================================ */
window.PWAgentProject = (() => {
  /* profile → 编辑器里的纹理槽位与尺寸约定（见 embedded entity.html） */
  const PROFILES = {
    humanoid: {
      label:'人形盔甲', badge:'实体', meta:'人形盔甲 · 64×32 · 2 纹理',
      kind:'vanilla_armor', w:64, h:32,
      slots:['layer1', 'layer2'], required:['layer1']
    },
    wolf: {
      label:'狼铠', badge:'狼铠', meta:'狼铠 · 64×32 · 整张',
      kind:'entity_equipment', w:64, h:32,
      slots:['body'], required:['body']
    },
    horse: {
      label:'马铠', badge:'马铠', meta:'马铠 · 64×64 · 整张',
      kind:'entity_equipment', w:64, h:64,
      slots:['body'], required:['body']
    },
    nautilus: {
      label:'鹦鹉螺铠', badge:'鹦鹉螺铠', meta:'鹦鹉螺铠 · 128×128 · 整张',
      kind:'entity_equipment', w:128, h:128,
      slots:['body'], required:['body']
    },
    ghast: {
      label:'快乐恶魂挽具', badge:'恶魂挽具', meta:'快乐恶魂挽具 · 128×128 · 整张',
      kind:'entity_equipment', w:128, h:128,
      slots:['body'], required:['body']
    },
    elytra: {
      label:'鞘翅', badge:'鞘翅', meta:'鞘翅 · 64×32 · 整张',
      kind:'entity_equipment', w:64, h:32,
      slots:['body'], required:['body']
    }
  };
  const PROFILE_IDS = Object.keys(PROFILES);

  function requireString(args, key, label){
    const value = args && typeof args[key] === 'string' ? args[key].trim() : '';
    if(!value) throw new Error('缺少参数 ' + (label || key));
    return value;
  }
  function isDataURL(value){
    return typeof value === 'string' && /^data:image\/[a-z0-9.+-]+(?:;[^,]*)?,/i.test(value);
  }
  function textureAPI(){
    const api = window.PWAgentTexture;
    if(!api) throw new Error('纹理工具尚未加载，请刷新页面后重试');
    return api;
  }
  function uid(prefix){
    return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  }

  /* 指定工作区 → 当前工作区；没有可用项目工作区时抛错 */
  function targetWorkspace(workspaceId){
    if(typeof WS === 'undefined' || !Array.isArray(WS)) throw new Error('仓库数据尚未加载');
    const picked = workspaceId
      ? WS.find(w => w.id === workspaceId && !w.assetLibrary)
      : null;
    const ws = picked || (typeof currentWS === 'function' ? currentWS() : null);
    if(!ws || ws.assetLibrary)
      throw new Error(workspaceId ? '找不到指定工作区：' + workspaceId : '当前没有可用的项目工作区，请先选择或创建工作区');
    return ws;
  }

  function ensureCategory(ws, category){
    if(!Array.isArray(ws.cats)) ws.cats = [];
    const name = typeof category === 'string' ? category.trim() : '';
    if(name){
      let cat = ws.cats.find(c => c.name === name);
      if(!cat){
        cat = { id:uid('c'), name, open:true, cards:[] };
        ws.cats.unshift(cat);
      }
      if(!Array.isArray(cat.cards)) cat.cards = [];
      return cat;
    }
    let cat = ws.cats[0];
    if(!cat){
      cat = { id:uid('c'), name:'默认', open:true, cards:[] };
      ws.cats.unshift(cat);
    }
    if(!Array.isArray(cat.cards)) cat.cards = [];
    return cat;
  }

  function previewKind(card){
    if(!card) return null;
    if(card.composite && typeof card.composite === 'object') return 'composite';
    if(card.block && typeof card.block === 'object') return 'block';
    if(card.armor && typeof card.armor === 'object') return 'armor';
    return null;
  }
  function hasOwnTextures(value){
    return !!value && typeof value === 'object' && Object.keys(value).length > 0;
  }
  function cardHasTextures(card, kind){
    if(kind === 'block'){
      const block = card.block || {};
      return hasOwnTextures(block.textures) ||
        hasOwnTextures(block.custom && block.custom.textures);
    }
    if(kind === 'composite'){
      const composite = card.composite || {};
      return (Array.isArray(composite.sources) && composite.sources.some(Boolean)) ||
        hasOwnTextures(composite.textures);
    }
    if(kind === 'armor'){
      return hasOwnTextures(card.armor && card.armor.textures);
    }
    return false;
  }

  /* ---------------- 只读枚举 ---------------- */
  function listPreviews(args){
    args = args || {};
    const ws = targetWorkspace(args.workspaceId);
    const out = [];
    const walk = cards => {
      (Array.isArray(cards) ? cards : []).forEach(card => {
        if(!card) return;
        if(card.type === 'folder'){
          walk(card.cards);
          return;
        }
        const kind = previewKind(card);
        if(!kind) return;
        out.push({
          cardId: card.id,
          name: card.name || '',
          kind,
          hasTextures: cardHasTextures(card, kind),
          meta: card.meta || ''
        });
      });
    };
    (Array.isArray(ws.cats) ? ws.cats : []).forEach(cat => walk(cat.cards));
    return out;
  }

  /* ---------------- 实体预览卡 ---------------- */
  async function resolveSlotTexture(slot, profile, direct, assetIds, warnings){
    const def = PROFILES[profile];
    let dataURL = null, width = 0, height = 0;

    /* 直接 dataURL 优先；否则从素材库纹理 ID 取 */
    const directURL = direct && direct[slot];
    if(directURL != null && directURL !== ''){
      if(!isDataURL(directURL))
        throw new Error('textures.' + slot + ' 必须是 data:image 格式的 dataURL');
      if(typeof textureAPI().loadImageData !== 'function')
        throw new Error('纹理工具缺少 loadImageData，无法校验图片');
      const imageData = await textureAPI().loadImageData(directURL);
      dataURL = directURL;
      width = imageData.width;
      height = imageData.height;
    }else{
      const assetId = assetIds && assetIds[slot];
      if(assetId != null && assetId !== ''){
        if(typeof assetId !== 'string')
          throw new Error('textureAssetIds.' + slot + ' 必须是字符串');
        const texture = await textureAPI().getTexture(assetId);
        if(!isDataURL(texture.dataURL))
          throw new Error('素材 ' + assetId + ' 没有可用的 dataURL');
        dataURL = texture.dataURL;
        width = texture.width;
        height = texture.height;
      }
    }

    if(!dataURL) return null;
    if(!(width > 0 && height > 0))
      throw new Error('textures.' + slot + ' 的图片尺寸无效');
    if(width !== def.w || height !== def.h){
      warnings.push(slot + ' 纹理尺寸 ' + width + '×' + height +
        '，期望 ' + def.w + '×' + def.h + '；仍按原图创建');
    }
    return { dataURL, width, height };
  }

  async function resolveTextures(args, profile, warnings){
    const def = PROFILES[profile];
    const direct = args.textures == null ? {} : args.textures;
    const assetIds = args.textureAssetIds == null ? {} : args.textureAssetIds;
    if(typeof direct !== 'object' || Array.isArray(direct))
      throw new Error('textures 必须是对象');
    if(typeof assetIds !== 'object' || Array.isArray(assetIds))
      throw new Error('textureAssetIds 必须是对象');

    const resolved = {};
    for(const slot of def.slots){
      const texture = await resolveSlotTexture(slot, profile, direct, assetIds, warnings);
      if(texture) resolved[slot] = texture;
    }

    [direct, assetIds].forEach((source, sourceIndex) => {
      const label = sourceIndex === 0 ? 'textures' : 'textureAssetIds';
      Object.keys(source).forEach(key => {
        if(def.slots.includes(key)) return;
        warnings.push('已忽略 ' + label + '.' + key + '：' + profile + ' 只使用 ' + def.slots.join(' / '));
      });
    });

    for(const slot of def.required){
      if(!resolved[slot]){
        throw new Error(profile + ' 至少需要 ' + def.required.join(' / ') + ' 纹理，缺少 ' + slot);
      }
    }
    return resolved;
  }

  function textureSummary(resolved, profile){
    const out = {};
    PROFILES[profile].slots.forEach(slot => {
      const texture = resolved[slot];
      if(texture) out[slot] = { width: texture.width, height: texture.height };
    });
    return out;
  }

  async function addEntityPreview(args){
    args = args || {};
    const profile = typeof args.profile === 'string' ? args.profile.trim() : '';
    if(!PROFILES[profile])
      throw new Error('profile 必须是 ' + PROFILE_IDS.join(' / '));
    const def = PROFILES[profile];
    const warnings = [];
    const resolved = await resolveTextures(args, profile, warnings);

    const ws = targetWorkspace(args.workspaceId);
    const cat = ensureCategory(ws, args.category);
    let name = args.name == null ? def.label : String(args.name).trim();
    if(!name) name = def.label;

    let thumb = null;
    for(const slot of def.slots){
      if(resolved[slot]){ thumb = resolved[slot].dataURL; break; }
    }

    const textures = {};
    def.slots.forEach(slot => {
      if(resolved[slot]) textures[slot] = resolved[slot].dataURL;
    });

    const card = {
      id: 'ai' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
      name,
      type: 'item',
      badge: profile === 'humanoid' ? '实体' : def.badge,
      meta: def.meta,
      armor: {
        kind: def.kind,
        profile,
        textures
      },
      thumb
    };

    cat.cards.unshift(card);
    if(typeof saveData === 'function') saveData();
    if(typeof refreshList === 'function') refreshList();

    let opened = false;
    if(args.openPreview !== false){
      if(typeof window.openEntityEditor !== 'function')
        throw new Error('实体编辑器尚未加载，无法打开预览');
      window.openEntityEditor(card);
      opened = true;
    }

    return {
      cardId: card.id,
      name,
      profile,
      textures: textureSummary(resolved, profile),
      opened,
      warnings
    };
  }

  /* ---------------- 方块自定义模型 ---------------- */
  function normalizeElements(elements){
    if(!Array.isArray(elements)) throw new Error('elements 必须是数组');
    return elements.map((element, index) => {
      if(!element || typeof element !== 'object' || Array.isArray(element))
        throw new Error('elements[' + index + '] 必须是对象');
      const from = Array.isArray(element.from) ? element.from : null;
      const to = Array.isArray(element.to) ? element.to : null;
      if(!from || from.length !== 3)
        throw new Error('elements[' + index + '].from 必须是长度 3 的数组');
      if(!to || to.length !== 3)
        throw new Error('elements[' + index + '].to 必须是长度 3 的数组');
      const fromVec = from.map(value => Number(value));
      const toVec = to.map(value => Number(value));
      if(!fromVec.every(Number.isFinite))
        throw new Error('elements[' + index + '].from 必须是三个数字');
      if(!toVec.every(Number.isFinite))
        throw new Error('elements[' + index + '].to 必须是三个数字');
      return Object.assign({}, element, { from:fromVec, to:toVec });
    });
  }

  function attachBlockModel(args){
    args = args || {};
    const cardId = requireString(args, 'cardId');
    if(typeof findCardAnywhere !== 'function')
      throw new Error('仓库查找功能尚未加载');
    const hit = findCardAnywhere(cardId);
    if(!hit || !hit.card) throw new Error('找不到卡片：' + cardId);
    const card = hit.card;
    if(!card.block || typeof card.block !== 'object')
      throw new Error('卡片不是方块卡，无法挂载方块模型：' + cardId);

    const elements = normalizeElements(args.elements);
    let textures = args.textures;
    if(textures == null) textures = {};
    if(typeof textures !== 'object' || Array.isArray(textures))
      throw new Error('textures 必须是对象');

    const name = String(args.name || 'AI 模型').trim() || 'AI 模型';
    const parent = args.parent == null ? '' : String(args.parent).trim();

    card.block.model = 'custom';
    card.block.custom = { name, parent, elements, textures };

    if(typeof saveData === 'function') saveData();
    if(typeof refreshList === 'function') refreshList();

    if(args.openEditor === true){
      if(typeof window.openBlockEditor !== 'function')
        throw new Error('方块编辑器尚未加载，无法打开');
      window.openBlockEditor(card);
    }

    return { cardId: card.id, name, elements: elements.length };
  }

  /* ---------------- 打开预览 ---------------- */
  function openPreview(args){
    args = args || {};
    const cardId = requireString(args, 'cardId');
    if(typeof findCardAnywhere !== 'function')
      throw new Error('仓库查找功能尚未加载');
    const hit = findCardAnywhere(cardId);
    if(!hit || !hit.card) throw new Error('找不到卡片：' + cardId);
    const card = hit.card;
    const kind = previewKind(card);
    if(!kind) throw new Error('这张卡片没有可预览的方块或实体数据：' + cardId);

    const opener = kind === 'composite' ? window.openCompositePreview
      : kind === 'block' ? window.openBlockPreview
      : window.openArmorPreview;
    if(typeof opener !== 'function')
      throw new Error('预览功能尚未加载，请刷新页面后重试');
    opener(card);
    return { kind };
  }

  /* ---------------- 工具定义（供 agent 注册） ---------------- */
  const tools = [
    {
      name: 'project_list_previews',
      description: '扫描指定或当前项目工作区，列出能打开 3D 预览的卡片：方块、复合纹理方块、实体装备。只返回 cardId、名称、类型、是否已有纹理和元信息，不返回任何图片数据。',
      parameters: {
        type: 'object',
        properties: {
          workspaceId: { type:'string', description:'项目工作区 ID；省略时使用当前工作区' }
        }
      },
      destructive: false,
      handler: listPreviews
    },
    {
      name: 'project_add_entity_preview',
      description: '新建一张实体装备预览卡并（默认）打开实体编辑器。支持 humanoid 人形盔甲、wolf 狼铠、horse 马铠、nautilus 鹦鹉螺铠、ghast 快乐恶魂挽具、elytra 鞘翅。humanoid 至少需要 layer1，可选 layer2；其他 profile 使用 body。纹理可直接传 dataURL，也可用 textureAssetIds 引用素材库；尺寸不符只给 warning，仍会创建。',
      parameters: {
        type: 'object',
        properties: {
          profile: {
            type: 'string',
            enum: PROFILE_IDS,
            description: '实体纹理类型'
          },
          name: { type:'string', description:'卡片名称；省略时使用该类型的中文名' },
          workspaceId: { type:'string', description:'目标项目工作区 ID；省略时使用当前工作区' },
          category: { type:'string', description:'目标分类名称；不存在时会新建该分类' },
          openPreview: { type:'boolean', description:'创建后是否打开实体编辑器，默认 true' },
          textures: {
            type: 'object',
            description: '直接提供纹理 dataURL：humanoid 用 layer1 / layer2，其余 profile 用 body',
            properties: {
              body: { type:'string', description:'整张装备纹理 dataURL（非 humanoid）' },
              layer1: { type:'string', description:'人形盔甲层 1 dataURL' },
              layer2: { type:'string', description:'人形盔甲层 2（护腿）dataURL' }
            }
          },
          textureAssetIds: {
            type: 'object',
            description: '从素材库引用纹理资产 ID：humanoid 用 layer1 / layer2，其余 profile 用 body',
            properties: {
              body: { type:'string', description:'整张装备纹理 assetId（非 humanoid）' },
              layer1: { type:'string', description:'人形盔甲层 1 assetId' },
              layer2: { type:'string', description:'人形盔甲层 2（护腿）assetId' }
            }
          }
        },
        required: ['profile']
      },
      destructive: true,
      handler: addEntityPreview
    },
    {
      name: 'project_attach_block_model',
      description: '给已有方块卡挂上 Minecraft 方块模型 JSON（elements + textures，可带 parent），并把卡片方块模型设为 custom。elements 每项必须有 from / to 三个数字。只支持 Minecraft 方块模型 JSON，不是 Blockbench .bbmodel，不能转换 .bbmodel 文件。',
      parameters: {
        type: 'object',
        properties: {
          cardId: { type:'string', description:'目标方块卡片的 ID' },
          name: { type:'string', description:'自定义模型名称，默认「AI 模型」' },
          parent: { type:'string', description:'Minecraft 方块模型 parent，例如 minecraft:block/cube_all；可省略' },
          elements: {
            type: 'array',
            description: 'Minecraft 方块模型 elements 数组',
            items: {
              type: 'object',
              properties: {
                from: {
                  type: 'array',
                  description: '起点坐标 [x,y,z]',
                  items: { type:'number' },
                  minItems: 3,
                  maxItems: 3
                },
                to: {
                  type: 'array',
                  description: '终点坐标 [x,y,z]',
                  items: { type:'number' },
                  minItems: 3,
                  maxItems: 3
                }
              },
              required: ['from', 'to']
            }
          },
          textures: {
            type: 'object',
            description: 'Minecraft 方块模型 textures 映射，例如 {"all":"#texture"}'
          },
          openEditor: { type:'boolean', description:'挂载后是否打开方块编辑器，默认 false' }
        },
        required: ['cardId', 'elements']
      },
      destructive: true,
      handler: attachBlockModel
    },
    {
      name: 'project_open_preview',
      description: '打开指定卡片的 3D 预览。方块、复合纹理方块、实体装备会分别调用对应预览；卡片缺少完整数据时由现有预览逻辑退回编辑器。返回卡片类型 kind。',
      parameters: {
        type: 'object',
        properties: {
          cardId: { type:'string', description:'要预览的卡片 ID' }
        },
        required: ['cardId']
      },
      destructive: false,
      handler: openPreview
    }
  ];

  function register(agent){
    const target = agent || window.PWAgent;
    if(!target || typeof target.registerTool !== 'function') return 0;
    tools.forEach(tool => target.registerTool(tool));
    return tools.length;
  }

  const api = {
    PROFILES,
    listPreviews,
    addEntityPreview,
    attachBlockModel,
    openPreview,
    tools,
    register
  };
  window.PWAgentProject = api;

  /* 同页加载时尽量自动注册；agent 晚于本文件加载则等 DOMContentLoaded 再试一次。 */
  let registered = false;
  try{ registered = register() > 0; }catch(_){ }
  if(!registered && typeof document !== 'undefined' && document.readyState === 'loading'){
    document.addEventListener('DOMContentLoaded', () => { try{ register(); }catch(_){ } }, { once:true });
  }
  return api;
})();
