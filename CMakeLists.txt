# CMake build for Linux, MinGW-w64 and the web (Emscripten, with emcmake); the Visual Studio projects in Source/Game are separate.
cmake_minimum_required(VERSION 3.16)
project(Maple LANGUAGES C CXX)

set(BIBIM_BUILD_TESTS OFF CACHE BOOL "Build the Bibim engine unit tests")
add_subdirectory(Source/bibim)

file(GLOB_RECURSE MAPLE_SOURCES CONFIGURE_DEPENDS ${CMAKE_CURRENT_SOURCE_DIR}/Source/Game/Maple/*.cpp)
add_executable(Maple WIN32 ${MAPLE_SOURCES})
target_include_directories(Maple PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/Source/Game)
target_link_libraries(Maple PRIVATE Bibim)

if(MINGW)
    # Carry the MinGW runtime so Maple.exe runs without its DLLs.
    target_link_options(Maple PRIVATE -static)
endif()

if(EMSCRIPTEN)
    # The game opens "Asset/..." from the working directory, which is / on the web.
    set(MAPLE_ASSETS ${CMAKE_CURRENT_SOURCE_DIR}/Deploy/Asset)
    set(MAPLE_SHELL ${CMAKE_CURRENT_SOURCE_DIR}/Source/Game/Web/shell.html)
    set_target_properties(Maple PROPERTIES SUFFIX .html)
    # --preload-file separates the source from the destination with @.
    string(REPLACE "@" "@@" MAPLE_ASSETS_ESCAPED "${MAPLE_ASSETS}")
    target_link_options(Maple PRIVATE
        "SHELL:--preload-file \"${MAPLE_ASSETS_ESCAPED}@/Asset\""
        "SHELL:--shell-file \"${MAPLE_SHELL}\""
        -sALLOW_MEMORY_GROWTH)

    # Link again when only the assets or the page change. The list file changes when an asset is
    # removed, or added with an old timestamp.
    file(GLOB_RECURSE MAPLE_ASSET_FILES CONFIGURE_DEPENDS ${MAPLE_ASSETS}/*)
    set(MAPLE_ASSET_LIST ${CMAKE_CURRENT_BINARY_DIR}/MapleAssets.txt)
    file(GENERATE OUTPUT ${MAPLE_ASSET_LIST} CONTENT "${MAPLE_ASSET_FILES}")
    set_property(TARGET Maple APPEND PROPERTY LINK_DEPENDS
        ${MAPLE_ASSET_FILES} ${MAPLE_ASSET_LIST} ${MAPLE_SHELL})
endif()
