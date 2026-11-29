cmake_minimum_required(VERSION 3.22.1)
project("stevedeck_node")

add_library(stevedeck_node SHARED native-lib.cpp)

add_library(libnode SHARED IMPORTED)
set_target_properties(
    libnode
    PROPERTIES
    IMPORTED_LOCATION "${CMAKE_CURRENT_SOURCE_DIR}/../jniLibs/${ANDROID_ABI}/libnode.so"
)

target_include_directories(
    stevedeck_node
    PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/node-include"
)

find_library(log-lib log)

target_link_libraries(
    stevedeck_node
    libnode
    ${log-lib}
)
