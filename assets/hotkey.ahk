; IronVault 全局热键（AutoHotkey v1）
; 热键映射由 iv 维护：config/hotkeys.txt（AHK 组合<TAB>条目 ID）。
; 启动时读取映射并动态注册；iv hotkeys set/remove/prune 修改后会重启本脚本。
; 下面的静态 ^!g/^!m 是 legacy 兼容行，迁移到映射后可删除。
; 本文件必须保存为 UTF-8 with BOM。

#SingleInstance Force

VAULT := "node"
VAULT_CMD := A_ScriptDir "\..\src\cli.js"
MAP_FILE := A_ScriptDir "\..\config\hotkeys.txt"
HotkeyMap := {}

LoadHotkeyMap()
return

; ===== legacy 静态热键（迁移后可删除）=====
^!g::TypeEntry("github")
^!m::TypeEntry("gmail")

LoadHotkeyMap() {
    global HotkeyMap, MAP_FILE
    HotkeyMap := {}
    if (!FileExist(MAP_FILE))
        return
    Loop, Read, %MAP_FILE%
    {
        line := A_LoopReadLine
        if (line = "" || SubStr(line, 1, 1) = "#" || SubStr(line, 1, 1) = ";")
            continue
        StringSplit, part, line, %A_Tab%
        if (part0 < 2)
            continue
        combo := part1
        id := part2
        if (combo = "" || id = "")
            continue
        Hotkey, %combo%, TypeEntryById, On
        HotkeyMap[combo] := id
    }
}

TypeEntryById:
    combo := A_ThisHotkey
    id := HotkeyMap[combo]
    if (!id) {
        MsgBox, 未找到热键映射: %combo%
        return
    }
    WinGet, targetId, ID, A
    if (!targetId) {
        MsgBox, 无法获取当前前台窗口，已取消
        return
    }
    RunWait, %VAULT% "%VAULT_CMD%" type %id% --target-hwnd %targetId%
return

; legacy：按标题关键词键入（迁移后由 TypeEntryById 替代）
TypeEntry(keyword) {
    global VAULT, VAULT_CMD
    WinGet, targetId, ID, A
    if (!targetId) {
        MsgBox, 无法获取当前前台窗口，已取消
        return
    }
    RunWait, %VAULT% "%VAULT_CMD%" type %keyword% --target-hwnd %targetId%
}
